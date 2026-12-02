import {
  Injectable,
  Logger,
  UnauthorizedException,
  NotFoundException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { WebsitesService } from '../websites/websites.service';
import { ContentTypeService } from '../Articles/registry/content-type.service';
import { WordPressClientService } from '../websites/wordpress-client.service';
import { encryptText, decryptText } from '../../common/utils/encryption.util';
import { ContentTypeSchemaStatus, WebsiteStatus, WorkflowStatus } from '@prisma/client';
import {
  PluginConnectDto,
  PluginSyncPullDto,
  PluginSyncAckDto,
} from './dto/plugin-connect.dto';

@Injectable()
export class WpConnectorService {
  private readonly logger = new Logger(WpConnectorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly websitesService: WebsitesService,
    private readonly wpClient: WordPressClientService,
    private readonly contentTypeService: ContentTypeService,
  ) {}

  /**
   * Generates a short-lived (10-minute) Connect Token bound to the authenticated user.
   */
  async createConnectToken(userId: string) {
    const secret = this.configService.get<string>('jwt.secret') || process.env.JWT_SECRET;
    const expiresInSeconds = 600;

    const connectToken = await this.jwtService.signAsync(
      { sub: userId, purpose: 'wp_plugin_connect' },
      { secret, expiresIn: expiresInSeconds },
    );

    const appUrl = (
      this.configService.get<string>('app.appUrl') ||
      process.env.APP_URL ||
      'http://localhost:3000'
    ).replace(/\/+$/, '');
    const apiPrefix = this.configService.get<string>('app.apiPrefix') || 'api/v1';

    return {
      connectToken,
      expiresInSeconds,
      connectEndpoint: `${appUrl}/${apiPrefix}/wp-connector/connect`,
      syncEndpoint: `${appUrl}/${apiPrefix}/wp-connector/sync`,
      downloadUrl: `${appUrl}/${apiPrefix}/wp-connector/plugin/download`,
    };
  }

  /**
   * Called by the WordPress plugin to register the site.
   * Uses direct REST when reachable, or automatically falls back to Plugin Outbound Mode
   * when Cloudflare/WAF blocks inbound REST API calls.
   */
  async connectFromPlugin(dto: PluginConnectDto) {
    const secret = this.configService.get<string>('jwt.secret') || process.env.JWT_SECRET;

    let payload: any;
    try {
      payload = await this.jwtService.verifyAsync(dto.connectToken, { secret });
    } catch {
      throw new UnauthorizedException(
        'Connect token is invalid or expired. Generate a new one in WP-Automation.',
      );
    }

    if (!payload?.sub || payload?.purpose !== 'wp_plugin_connect') {
      throw new UnauthorizedException('Invalid connect token purpose.');
    }

    const userId = String(payload.sub);

    // 1. Attempt normal direct REST connection first
    try {
      const website = await this.websitesService.create(
        {
          name: dto.name,
          url: dto.url,
          username: dto.username,
          applicationPassword: dto.applicationPassword,
        } as any,
        userId,
      );

      let discoveredCount = 0;
      try {
        const types = await this.contentTypeService.discoverAndSync(website.id, userId);
        discoveredCount = types.length;
      } catch (err: any) {
        this.logger.warn(
          `Website ${website.id} connected, but auto-discovery failed: ${err.message}`,
        );
      }

      return {
        connected: true,
        mode: 'direct',
        websiteId: website.id,
        name: website.name,
        url: website.url,
        status: website.status,
        discoveredContentTypes: discoveredCount,
      };
    } catch (directErr: any) {
      // 2. If direct REST is blocked (e.g. Cloudflare 403) and plugin pushed siteSecret + contentTypes,
      // register in Plugin Outbound Mode!
      if (!dto.siteSecret) {
        throw directErr;
      }

      this.logger.warn(
        `Direct REST blocked for ${dto.url} (${directErr.message}). Activating Plugin Outbound Mode.`,
      );

      const normalizedUrl = this.wpClient.normalizeUrl(dto.url);
      const restApiUrl = this.wpClient.getRestApiBase(normalizedUrl);
      const encryptedSecret = encryptText(`WPA_PLUGIN:${dto.siteSecret}`);

      // Reuse existing website for this normalized URL if present, otherwise create
      const existing = await this.prisma.website.findFirst({
        where: { url: normalizedUrl, createdById: userId },
      });

      const website = existing
        ? await this.prisma.website.update({
            where: { id: existing.id },
            data: {
              name: dto.name || existing.name,
              username: dto.username,
              applicationPassword: encryptedSecret,
              status: WebsiteStatus.CONNECTED,
              lastError: null,
              lastSyncAt: new Date(),
            },
          })
        : await this.prisma.website.create({
            data: {
              name: dto.name || normalizedUrl,
              url: normalizedUrl,
              restApiUrl,
              username: dto.username,
              applicationPassword: encryptedSecret,
              status: WebsiteStatus.CONNECTED,
              lastError: null,
              lastSyncAt: new Date(),
              createdById: userId,
            },
          });

      // Upsert content types & layout blueprints pushed directly by the plugin
      let discoveredCount = 0;
      const pushedSlugs: string[] = [];
      if (Array.isArray(dto.contentTypes)) {
        for (const ct of dto.contentTypes) {
          if (!ct?.slug) continue;
          pushedSlugs.push(ct.slug);
          const schemaPayload: Record<string, any> = {};
          if (ct.layoutBlueprint) {
            schemaPayload._layoutBlueprint = ct.layoutBlueprint;
          }
          if (Array.isArray(ct.recentPosts)) {
            schemaPayload._cachedPosts = ct.recentPosts;
          }

          await this.prisma.contentType.upsert({
            where: {
              websiteId_slug: {
                websiteId: website.id,
                slug: ct.slug,
              },
            },
            update: {
              name: ct.name || ct.slug,
              description: ct.description || null,
              restNamespace: ct.restNamespace || 'wp/v2',
              restBase: ct.restBase || ct.slug,
              hierarchical: Boolean(ct.hierarchical),
              supports: ct.supports || {},
              taxonomies: ct.taxonomies || [],
              schema: schemaPayload,
              schemaStatus: ContentTypeSchemaStatus.FULLY_DISCOVERED,
              isActive: true,
              lastDiscoveredAt: new Date(),
            },
            create: {
              websiteId: website.id,
              slug: ct.slug,
              name: ct.name || ct.slug,
              description: ct.description || null,
              restNamespace: ct.restNamespace || 'wp/v2',
              restBase: ct.restBase || ct.slug,
              hierarchical: Boolean(ct.hierarchical),
              supports: ct.supports || {},
              taxonomies: ct.taxonomies || [],
              schema: schemaPayload,
              schemaStatus: ContentTypeSchemaStatus.FULLY_DISCOVERED,
              isActive: true,
            },
          });
          discoveredCount++;
        }

        if (pushedSlugs.length > 0) {
          await this.prisma.contentType.deleteMany({
            where: {
              websiteId: website.id,
              slug: { notIn: pushedSlugs },
              snapshots: { none: {} },
            },
          });
          await this.prisma.contentType.updateMany({
            where: {
              websiteId: website.id,
              slug: { notIn: pushedSlugs },
            },
            data: { isActive: false },
          });
        }
      }

      return {
        connected: true,
        mode: 'plugin_outbound',
        websiteId: website.id,
        name: website.name,
        url: website.url,
        status: website.status,
        discoveredContentTypes: discoveredCount,
      };
    }
  }

  /**
   * Verifies websiteId + siteSecret from the WordPress plugin for outbound sync.
   */
  private async verifyPluginWebsite(websiteId: string, siteSecret: string) {
    const website = await this.prisma.website.findUnique({ where: { id: websiteId } });
    if (!website) {
      throw new UnauthorizedException('Website not found.');
    }

    const decrypted = decryptText(website.applicationPassword);
    const expected = decrypted.startsWith('WPA_PLUGIN:')
      ? decrypted.slice('WPA_PLUGIN:'.length)
      : decrypted;

    if (!siteSecret || expected !== siteSecret) {
      throw new UnauthorizedException('Invalid siteSecret for plugin sync.');
    }

    return website;
  }

  /**
   * WordPress plugin polls this endpoint to pull pending publish/draft/delete jobs.
   */
  async pullPendingJobs(dto: PluginSyncPullDto) {
    const website = await this.verifyPluginWebsite(dto.websiteId, dto.siteSecret);

    if (dto.recentPostsByType && typeof dto.recentPostsByType === 'object') {
      const existingTypes = await this.prisma.contentType.findMany({
        where: { websiteId: website.id, isActive: true },
        select: { id: true, slug: true, schema: true },
      });
      for (const ct of existingTypes) {
        const posts = dto.recentPostsByType[ct.slug];
        if (!Array.isArray(posts)) continue;
        const currentSchema =
          ct.schema && typeof ct.schema === 'object' ? (ct.schema as Record<string, any>) : {};
        await this.prisma.contentType.update({
          where: { id: ct.id },
          data: {
            schema: { ...currentSchema, _cachedPosts: posts },
            lastDiscoveredAt: new Date(),
          },
        });
      }
    }

    const snapshots = await this.prisma.contentSnapshot.findMany({
      where: {
        websiteId: website.id,
        workflowStatus: WorkflowStatus.PUBLISHING,
      },
      include: {
        contentType: true,
      },
      orderBy: { updatedAt: 'asc' },
      take: 10,
    });

    const jobs = snapshots
      .map((snap) => {
        const orig: any = snap.originalData || {};
        const pending = orig.pendingPluginAction;
        if (!pending) return null;

        return {
          articleId: snap.id,
          action: pending.action as 'publish' | 'draft' | 'pending' | 'delete',
          forceDelete: Boolean(pending.force),
          wpPostId: snap.wpPostId || null,
          postType: snap.contentType.slug,
          title: snap.title,
          slug: snap.slug,
          contentHtml: pending.contentHtml !== undefined ? pending.contentHtml : (snap.rawContent || ''),
          excerpt: snap.metaDescription || '',
          featuredMediaUrl:
            pending.featuredMediaUrl !== undefined ? pending.featuredMediaUrl : (snap.featuredMediaUrl || null),
          customFields: snap.customFields || {},
          taxonomies: snap.taxonomiesData || {},
        };
      })
      .filter(Boolean);

    await this.prisma.website.update({
      where: { id: website.id },
      data: { lastSyncAt: new Date() },
    });

    return { jobs };
  }

  /**
   * WordPress plugin reports results after creating/updating/deleting posts locally.
   */
  async ackSyncJobs(dto: PluginSyncAckDto) {
    await this.verifyPluginWebsite(dto.websiteId, dto.siteSecret);

    let processed = 0;
    for (const res of dto.results || []) {
      const snap = await this.prisma.contentSnapshot.findUnique({
        where: { id: res.articleId },
      });
      if (!snap || snap.websiteId !== dto.websiteId) continue;

      const orig: any = snap.originalData || {};
      const pending = orig.pendingPluginAction;

      if (res.success && pending?.action === 'delete') {
        await this.prisma.contentSnapshot.delete({ where: { id: snap.id } });
        processed++;
        continue;
      }

      const nextOrig = { ...orig };
      delete nextOrig.pendingPluginAction;

      if (res.success) {
        const isPublish = (res.wpStatus || pending?.action) === 'publish';
        await this.prisma.contentSnapshot.update({
          where: { id: snap.id },
          data: {
            wpPostId: res.wpPostId ?? snap.wpPostId,
            wpUrl: res.wpUrl ?? snap.wpUrl,
            wpStatus: res.wpStatus ?? (isPublish ? 'publish' : 'draft'),
            workflowStatus: isPublish ? WorkflowStatus.PUBLISHED : WorkflowStatus.IMPORTED,
            wpPublishedAt: isPublish ? new Date() : snap.wpPublishedAt,
            originalData: nextOrig,
          },
        });
      } else {
        await this.prisma.contentSnapshot.update({
          where: { id: snap.id },
          data: {
            workflowStatus: WorkflowStatus.FAILED,
            originalData: {
              ...nextOrig,
              lastSyncError: res.error || 'Plugin sync failed',
            },
          },
        });
      }
      processed++;
    }

    return { processed };
  }

  /**
   * Saves a licensed image locally on the backend so Cloudflare-protected WordPress sites
   * can download it during outbound sync.
   */
  saveRelayMedia(buffer: Buffer, originalName: string): string {
    const dir = join(process.cwd(), 'uploads', 'relay');
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const ext = (originalName.split('.').pop() || 'jpg').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'jpg';
    const filename = `media-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    writeFileSync(join(dir, filename), buffer);

    const appUrl = (
      this.configService.get<string>('app.appUrl') ||
      process.env.APP_URL ||
      'http://localhost:3000'
    ).replace(/\/+$/, '');
    const apiPrefix = this.configService.get<string>('app.apiPrefix') || 'api/v1';

    return `${appUrl}/${apiPrefix}/wp-connector/media/${filename}`;
  }

  getRelayMediaPath(filename: string): string {
    const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '');
    const filePath = join(process.cwd(), 'uploads', 'relay', safe);
    if (!existsSync(filePath)) {
      throw new NotFoundException('Media file not found.');
    }
    return filePath;
  }

  /**
   * Resolves the packaged WordPress plugin zip path from src/ (or dist/).
   */
  getPluginZipPath(): string {
    const candidates = [
      join(process.cwd(), 'src', 'modules', 'wp-connector', 'plugin', 'wp-automation-connector.zip'),
      join(__dirname, 'plugin', 'wp-automation-connector.zip'),
    ];

    for (const p of candidates) {
      if (existsSync(p)) {
        return p;
      }
    }

    throw new NotFoundException('WordPress connector plugin archive not found on server.');
  }
}
