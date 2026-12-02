import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { WebsitesService } from '../websites/websites.service';
import { ContentTypeService } from '../Articles/registry/content-type.service';
import { AiEngineService } from '../ai-engine/ai-engine.service';
import { MediaDiscoveryService } from '../media-discovery/media-discovery.service';
import { WpPublisherService } from './services/wp-publisher.service';
import { ProcessArticleRequestDto } from './dto/process-article.dto';
import { UpdateArticleDraftDto } from './dto/update-article-draft.dto';
import { ParsedArticleResult } from '../ai-engine/interfaces/parsed-article.interface';
import { WorkflowStatus } from '@prisma/client';

@Injectable()
export class ArticlesManagerService {
  private readonly logger = new Logger(ArticlesManagerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly websitesService: WebsitesService,
    private readonly contentTypeService: ContentTypeService,
    private readonly aiEngineService: AiEngineService,
    private readonly mediaDiscoveryService: MediaDiscoveryService,
    private readonly wpPublisherService: WpPublisherService,
  ) {}

  /**
   * Processes a raw text document with the AI Engine and Media Discovery,
   * saving the resulting structured draft into PostgreSQL.
   */
  async processAndCreateDraft(websiteId: string, dto: ProcessArticleRequestDto, userId?: string) {
    const contentType = await this.contentTypeService.findByWebsiteAndSlug(websiteId, dto.contentTypeSlug);
    const website = await this.websitesService.findById(websiteId);

    // Extract available taxonomies (real terms when discovered) and ACF fields from ContentType
    const availableCategories: Array<{ name: string; slug: string }> = [];
    const availableTags: Array<{ name: string; slug: string }> = [];

    if (Array.isArray(contentType.taxonomies)) {
      for (const tax of contentType.taxonomies as any[]) {
        const terms = Array.isArray(tax.terms) ? tax.terms : [];
        if (tax.slug === 'post_tag' || (!tax.hierarchical && tax.slug !== 'category')) {
          if (terms.length > 0) {
            availableTags.push(...terms.map((t: any) => ({ name: t.name, slug: t.slug })));
          } else {
            availableTags.push({ name: tax.name, slug: tax.slug });
          }
        } else {
          if (terms.length > 0) {
            availableCategories.push(...terms.map((t: any) => ({ name: t.name, slug: t.slug })));
          } else {
            availableCategories.push({ name: tax.name, slug: tax.slug });
          }
        }
      }
    }

    const acfFields = (contentType.schema as any)?.properties?.acf?.fields || [];
    const layoutBlueprint = (contentType.schema as any)?._layoutBlueprint || null;
    const supportedFeatures = Object.keys(contentType.supports || {});

    // Step 1: Structured Mode (skip backend AI) vs Raw Document Mode (use backend AI)
    let aiParsed: ParsedArticleResult;
    const isStructuredInput = Boolean(dto.title?.trim() && dto.contentHtml?.trim());

    if (isStructuredInput) {
      const cleanTitle = dto.title!.trim();
      const autoSlug = (dto.slug?.trim() || cleanTitle)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

      const imagePlaceholders =
        dto.imagePlaceholders && dto.imagePlaceholders.length > 0
          ? dto.imagePlaceholders.map((p, idx) => ({
              placeholderId: idx === 0 && !p.position ? 'featured_hero' : `placeholder_${idx + 1}`,
              position: p.position || (idx === 0 ? 'featured_hero' : 'after_h2_1'),
              recommendedSearch: p.recommendedSearch.trim(),
              fallbackSearch: p.fallbackSearch?.trim(),
              altText: p.altText?.trim() || cleanTitle,
              targetHeading: p.targetHeading,
            }))
          : [
              {
                placeholderId: 'featured_hero',
                position: 'featured_hero' as const,
                recommendedSearch: (dto.focusKeyword || cleanTitle)
                  .split(/\s+/)
                  .slice(0, 3)
                  .join(' '),
                altText: cleanTitle,
              },
            ];

      this.logger.log(
        `Using pre-structured input for "${website.name}" (Title: "${cleanTitle}", skipping backend AI call).`,
      );

      aiParsed = {
        title: cleanTitle,
        slug: autoSlug,
        focusKeyword: dto.focusKeyword?.trim() || '',
        metaDescription: dto.metaDescription?.trim() || '',
        contentHtml: dto.contentHtml!.trim(),
        imagePlaceholders,
        categorySlugs: dto.categorySlugs || [],
        tagSlugs: dto.tagSlugs || [],
        customFields: dto.customFields || {},
        summaryNotes: 'Structured directly by MCP client (backend AI bypassed).',
      };
    } else if (dto.rawDocument?.trim()) {
      this.logger.log(`Parsing raw document for website "${website.name}" (Type: "${contentType.name}")...`);
      aiParsed = await this.aiEngineService.parseArticle(
        dto.rawDocument,
        {
          websiteName: website.name,
          websiteUrl: website.url,
          contentTypeSlug: contentType.slug,
          contentTypeName: contentType.name,
          availableCategories,
          availableTags,
          supportedFeatures,
          acfFields,
          layoutBlueprint,
        },
        dto.preferredAiProvider,
      );
    } else {
      throw new BadRequestException(
        'Provide either rawDocument (for AI parsing) or both title and contentHtml (for pre-structured mode).',
      );
    }

    // Step 2: Run Media & Envato Discovery for recommended placeholders
    this.logger.log(`Discovering media assets for ${aiParsed.imagePlaceholders.length} layout placeholders...`);
    const matchedImages = await this.mediaDiscoveryService.discoverImagesForPlaceholders(
      aiParsed.imagePlaceholders,
    );

    const featuredImage = matchedImages.find((img) => img.position === 'featured_hero') || matchedImages[0];
    const featuredMediaUrl = featuredImage?.selectedAsset?.downloadUrl || null;

    // Step 2b: Dynamically inject images into contentHtml based on live layoutBlueprint
    const includeFeaturedInContent = Boolean(
      layoutBlueprint?.hasSamplePost && layoutBlueprint.featuredImageRenderedInTemplate === false,
    );
    const enrichedContentHtml = this.injectImagesIntoHtml(
      aiParsed.contentHtml,
      matchedImages,
      includeFeaturedInContent,
    );
    aiParsed.contentHtml = enrichedContentHtml;

    // Step 3: Save structured draft into database
    const snapshot = await this.prisma.contentSnapshot.create({
      data: {
        websiteId,
        contentTypeId: contentType.id,
        title: aiParsed.title,
        slug: aiParsed.slug,
        rawContent: enrichedContentHtml,
        rawExcerpt: aiParsed.metaDescription,
        rawDocument: dto.rawDocument || dto.contentHtml || '',
        focusKeyword: aiParsed.focusKeyword,
        metaDescription: aiParsed.metaDescription,
        wpStatus: 'draft',
        workflowStatus: WorkflowStatus.IMPORTED,
        featuredMediaUrl,
        originalData: {
          aiParsed,
          matchedImages,
        } as any,
        taxonomiesData: {
          categorySlugs: aiParsed.categorySlugs,
          tagSlugs: aiParsed.tagSlugs,
        },
        customFields: aiParsed.customFields,
      },
    });

    this.logger.log(`Draft article saved successfully (ID: ${snapshot.id}, Title: "${snapshot.title}")`);

    return {
      id: snapshot.id,
      websiteId: snapshot.websiteId,
      contentTypeSlug: contentType.slug,
      contentTypeName: contentType.name,
      title: snapshot.title,
      slug: snapshot.slug,
      focusKeyword: snapshot.focusKeyword,
      metaDescription: snapshot.metaDescription,
      contentHtml: snapshot.rawContent,
      workflowStatus: snapshot.workflowStatus,
      wpStatus: snapshot.wpStatus,
      featuredMediaUrl: snapshot.featuredMediaUrl,
      images: matchedImages,
      categories: aiParsed.categorySlugs,
      tags: aiParsed.tagSlugs,
      customFields: snapshot.customFields,
      summaryNotes: aiParsed.summaryNotes,
      createdAt: snapshot.createdAt,
    };
  }

  /**
   * Lists all articles (drafts and published) for a given website.
   */
  async listArticles(websiteId: string, page = 1, limit = 20, status?: string) {
    const skip = (Math.max(1, page) - 1) * limit;
    const where: any = { websiteId };

    if (status) {
      where.workflowStatus = status.toUpperCase();
    }

    const [total, items] = await Promise.all([
      this.prisma.contentSnapshot.count({ where }),
      this.prisma.contentSnapshot.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          contentType: {
            select: { name: true, slug: true },
          },
        },
      }),
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        wpPostId: item.wpPostId,
        title: item.title,
        slug: item.slug,
        contentType: item.contentType.name,
        contentTypeSlug: item.contentType.slug,
        workflowStatus: item.workflowStatus,
        wpStatus: item.wpStatus,
        wpUrl: item.wpUrl,
        focusKeyword: item.focusKeyword,
        featuredMediaUrl: item.featuredMediaUrl,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Retrieves single article preview with its matched images.
   */
  async getArticleById(id: string) {
    const item = await this.prisma.contentSnapshot.findUnique({
      where: { id },
      include: {
        contentType: true,
        website: { select: { id: true, name: true, url: true } },
      },
    });

    if (!item) {
      throw new NotFoundException(`Article with ID ${id} not found`);
    }

    const originalData: any = item.originalData || {};
    const matchedImages = originalData.matchedImages || [];

    return {
      id: item.id,
      website: item.website,
      contentType: {
        id: item.contentType.id,
        name: item.contentType.name,
        slug: item.contentType.slug,
      },
      wpPostId: item.wpPostId,
      title: item.title,
      slug: item.slug,
      focusKeyword: item.focusKeyword,
      metaDescription: item.metaDescription,
      contentHtml: item.rawContent,
      workflowStatus: item.workflowStatus,
      wpStatus: item.wpStatus,
      wpUrl: item.wpUrl,
      featuredMediaUrl: item.featuredMediaUrl,
      images: matchedImages,
      taxonomies: item.taxonomiesData,
      customFields: item.customFields,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  /**
   * Updates an existing article draft before publishing.
   */
  async updateArticleDraft(id: string, dto: UpdateArticleDraftDto) {
    const existing = await this.prisma.contentSnapshot.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Article with ID ${id} not found`);
    }

    const data: any = {};
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.slug !== undefined) data.slug = dto.slug;
    if (dto.focusKeyword !== undefined) data.focusKeyword = dto.focusKeyword;
    if (dto.metaDescription !== undefined) {
      data.metaDescription = dto.metaDescription;
      data.rawExcerpt = dto.metaDescription;
    }
    if (dto.contentHtml !== undefined) data.rawContent = dto.contentHtml;
    if (dto.featuredImageUrl !== undefined) data.featuredMediaUrl = dto.featuredImageUrl;
    if (dto.customFields !== undefined) data.customFields = dto.customFields;
    if (dto.categorySlugs !== undefined || dto.tagSlugs !== undefined) {
      const currentTax: any = existing.taxonomiesData || {};
      data.taxonomiesData = {
        categorySlugs: dto.categorySlugs ?? currentTax.categorySlugs,
        tagSlugs: dto.tagSlugs ?? currentTax.tagSlugs,
      };
    }

    const updated = await this.prisma.contentSnapshot.update({
      where: { id },
      data,
    });

    return {
      id: updated.id,
      title: updated.title,
      slug: updated.slug,
      focusKeyword: updated.focusKeyword,
      metaDescription: updated.metaDescription,
      featuredMediaUrl: updated.featuredMediaUrl,
      customFields: updated.customFields,
      updatedAt: updated.updatedAt,
    };
  }

  /**
   * Injects <figure class="wp-block-image"> blocks into contentHtml for inline placeholders
   * (and for the hero image when the live WordPress template does not render featured_media).
   */
  private injectImagesIntoHtml(
    html: string,
    matchedImages: any[],
    includeFeaturedInContent: boolean,
  ): string {
    let result = html || '';
    if (!matchedImages || matchedImages.length === 0) {
      return result;
    }

    const escapeAttr = (val: string) =>
      String(val || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    const buildFigure = (url: string, alt: string) =>
      `\n<figure class="wp-block-image size-large"><img src="${escapeAttr(url)}" alt="${escapeAttr(alt)}" /></figure>\n`;

    const hasAnyImgAlready = /<img\b/i.test(result);

    for (const img of matchedImages) {
      const url: string | undefined = img?.selectedAsset?.downloadUrl || img?.selectedAsset?.previewUrl;
      if (!url || result.includes(url)) continue;

      const pos = img.position || 'featured_hero';
      const figure = buildFigure(url, img.altText || img.selectedAsset?.title || '');

      if (pos === 'featured_hero') {
        if (!includeFeaturedInContent || hasAnyImgAlready) continue;
        const firstH2End = result.indexOf('</h2>');
        const firstPEnd = result.indexOf('</p>');
        if (firstPEnd !== -1 && (firstH2End === -1 || firstPEnd < firstH2End + 400)) {
          result = result.slice(0, firstPEnd + 4) + figure + result.slice(firstPEnd + 4);
        } else if (firstH2End !== -1) {
          result = result.slice(0, firstH2End + 5) + figure + result.slice(firstH2End + 5);
        } else {
          result = figure + result;
        }
        continue;
      }

      // Inline placeholders: try matching targetHeading first, then nth </h2>
      let inserted = false;
      if (img.targetHeading) {
        const needle = img.targetHeading.trim().toLowerCase();
        const h2Matches = [...result.matchAll(/<\/h2>/gi)];
        for (const m of h2Matches) {
          const idx = m.index ?? -1;
          const preceding = result.slice(Math.max(0, idx - 180), idx).toLowerCase();
          if (preceding.includes(needle.slice(0, 20))) {
            result = result.slice(0, idx + 5) + figure + result.slice(idx + 5);
            inserted = true;
            break;
          }
        }
      }

      if (!inserted) {
        const h2ClosingMatches = [...result.matchAll(/<\/h2>/gi)];
        const nthMatch = pos === 'after_h2_2' ? 1 : pos === 'after_h2_3' ? 2 : 0;
        if (pos === 'content_end') {
          result = result + figure;
        } else if (h2ClosingMatches.length > nthMatch) {
          const insertAt = (h2ClosingMatches[nthMatch].index ?? 0) + 5;
          result = result.slice(0, insertAt) + figure + result.slice(insertAt);
        } else {
          result = result + figure;
        }
      }
    }

    return result;
  }

  /**
   * Builds WordPress Basic Auth header and returns site URL + header + outbound-plugin flag.
   */
  private async getWpAuth(websiteId: string) {
    const credentials = await this.websitesService.getDecryptedCredentials(websiteId);
    const isPluginOutbound = credentials.applicationPassword.startsWith('WPA_PLUGIN:');
    const cleanPassword = credentials.applicationPassword.replace(/\s+/g, '');
    const authHeader = `Basic ${Buffer.from(`${credentials.username}:${cleanPassword}`).toString('base64')}`;
    return { siteUrl: credentials.url, authHeader, isPluginOutbound };
  }

  /**
   * Saves an uploaded image to uploads/relay/ so Cloudflare-protected WordPress sites
   * can pull it outbound during plugin sync.
   */
  private saveRelayMedia(buffer: Buffer, originalName: string): string {
    const dir = join(process.cwd(), 'uploads', 'relay');
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const ext =
      (originalName.split('.').pop() || 'jpg').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'jpg';
    const filename = `media-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    writeFileSync(join(dir, filename), buffer);

    const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
    const apiPrefix = process.env.API_PREFIX || 'api/v1';
    return `${appUrl}/${apiPrefix}/wp-connector/media/${filename}`;
  }

  /**
   * Replaces an image URL inside draft HTML and featuredMediaUrl when swapping/uploading media.
   */
  private replaceImageReferences(
    rawContent: string | null,
    featuredMediaUrl: string | null,
    isFeaturedSlot: boolean,
    oldUrl: string | undefined,
    newUrl: string,
  ) {
    let updatedContent = rawContent || '';
    if (oldUrl && updatedContent.includes(oldUrl)) {
      updatedContent = updatedContent.split(oldUrl).join(newUrl);
    }
    const updatedFeatured =
      isFeaturedSlot || (oldUrl && featuredMediaUrl === oldUrl)
        ? newUrl
        : featuredMediaUrl;
    return { updatedContent, updatedFeatured };
  }

  /**
   * Publishes an approved article directly to WordPress via the REST API.
   */
  async publishToWordPress(
    id: string,
    publishStatus: 'publish' | 'draft' | 'pending' = 'publish',
    allowPreviewImages = false,
    publishWithoutImages = false,
  ) {
    const article = await this.prisma.contentSnapshot.findUnique({
      where: { id },
      include: {
        contentType: true,
        website: true,
      },
    });

    if (!article) {
      throw new NotFoundException(`Article with ID ${id} not found`);
    }

    const originalData: any = article.originalData || {};
    const matchedImages: any[] = Array.isArray(originalData.matchedImages)
      ? originalData.matchedImages
      : [];
    const skipImageBlock = Boolean(allowPreviewImages || publishWithoutImages);

    // Preview Image Publish Guard: block accidental live publishing with Envato preview URLs
    if (publishStatus === 'publish' && !skipImageBlock) {
      const previewPlaceholders = matchedImages.filter((img) => img?.isPreviewOnly === true);
      const hasPreviewUrl =
        (article.featuredMediaUrl && article.featuredMediaUrl.includes('envatousercontent.com')) ||
        (article.rawContent && article.rawContent.includes('envatousercontent.com'));

      if (previewPlaceholders.length > 0 || hasPreviewUrl) {
        const pendingList = previewPlaceholders.map((p) => ({
          placeholderId: p.placeholderId,
          position: p.position,
          recommendedSearch: p.recommendedSearch,
          elementsSearchUrl: p.elementsSearchUrl,
        }));
        throw new BadRequestException({
          message:
            'Article still contains unreplaced Envato preview images. Upload licensed images via POST /media or pass allowPreviewImages / publishWithoutImages: true to publish without those images.',
          previewPlaceholders: pendingList,
        });
      }
    }

    // Never allow watermarked Envato preview URLs to be published to WordPress;
    // when publishing anyway / without images, strip unreplaced previews (or all images) for WP output
    // while keeping matchedImages intact in the dashboard for later upload.
    const { cleanHtml, cleanFeaturedUrl } = this.sanitizeImagesForPublish(
      article.rawContent || '',
      article.featuredMediaUrl || null,
      matchedImages,
      publishWithoutImages,
    );

    const { siteUrl, authHeader, isPluginOutbound } = await this.getWpAuth(article.websiteId);

    // Plugin Outbound Mode (Cloudflare/WAF bypass): queue job for the WordPress plugin to pull & execute
    if (isPluginOutbound) {
      const updated = await this.prisma.contentSnapshot.update({
        where: { id },
        data: {
          workflowStatus: WorkflowStatus.PUBLISHING,
          wpStatus: publishStatus,
          originalData: {
            ...originalData,
            pendingPluginAction: {
              action: publishStatus,
              contentHtml: cleanHtml,
              featuredMediaUrl: cleanFeaturedUrl,
              queuedAt: new Date().toISOString(),
            },
          } as any,
        },
      });

      this.logger.log(`Queued article ${id} (${publishStatus}) for Plugin Outbound sync.`);
      return {
        id: updated.id,
        wpPostId: updated.wpPostId,
        wpUrl: updated.wpUrl,
        wpStatus: publishStatus,
        workflowStatus: updated.workflowStatus,
        title: updated.title,
        queuedForPluginSync: true,
        message: 'Queued for WordPress plugin sync. It will sync automatically within ~1 minute (or click Sync Now in WP Admin).',
      };
    }

    // Step 1: Upload Featured Media to WordPress Media Library if not already uploaded
    let featuredMediaId: number | undefined = cleanFeaturedUrl ? article.featuredMediaId || undefined : undefined;
    if (!featuredMediaId && cleanFeaturedUrl) {
      this.logger.log(`Uploading featured image to WordPress Media Library...`);
      const mediaResult = await this.wpPublisherService.uploadMediaFromUrl(
        siteUrl,
        authHeader,
        cleanFeaturedUrl,
        article.title,
        article.metaDescription || article.title,
      );

      if (mediaResult) {
        featuredMediaId = mediaResult.id;
        this.logger.log(`Featured media uploaded successfully with ID: ${featuredMediaId}`);
      }
    }

    // Step 2: Publish or Update Post to WordPress REST API
    const existingWpPostId = article.wpPostId || undefined;
    const result = await this.wpPublisherService.publishPost(
      siteUrl,
      authHeader,
      article.contentType.restNamespace,
      article.contentType.restBase,
      {
        title: article.title,
        content: cleanHtml,
        excerpt: article.metaDescription || '',
        status: publishStatus,
        featured_media: featuredMediaId || undefined,
        acf: (article.customFields as any) || undefined,
      },
      existingWpPostId,
    );

    // Step 3: Update local snapshot with live WordPress details
    const workflowStatus =
      publishStatus === 'publish' ? WorkflowStatus.PUBLISHED : WorkflowStatus.IMPORTED;

    const updated = await this.prisma.contentSnapshot.update({
      where: { id },
      data: {
        wpPostId: result.wpPostId,
        wpUrl: result.wpUrl,
        wpStatus: result.wpStatus,
        workflowStatus,
        wpPublishedAt: publishStatus === 'publish' ? new Date() : article.wpPublishedAt,
        featuredMediaId: featuredMediaId || null,
      },
    });

    this.logger.log(
      `Article ${existingWpPostId ? 'updated' : 'published'} on WordPress! ID: ${result.wpPostId}, Status: ${result.wpStatus}, Live URL: ${result.wpUrl}`,
    );

    return {
      id: updated.id,
      wpPostId: updated.wpPostId,
      wpUrl: updated.wpUrl,
      wpStatus: updated.wpStatus,
      workflowStatus: updated.workflowStatus,
      title: updated.title,
      publishedAt: updated.wpPublishedAt,
    };
  }

  /**
   * Strips Envato preview URLs (or all images when publishWithoutImages is true)
   * from HTML and featuredMediaUrl before pushing to WordPress.
   */
  private sanitizeImagesForPublish(
    html: string,
    featuredMediaUrl: string | null,
    matchedImages: any[],
    stripAllImages: boolean,
  ): { cleanHtml: string; cleanFeaturedUrl: string | null } {
    if (stripAllImages) {
      const withoutFigures = html.replace(/<figure\b[^>]*class="[^"]*wp-block-image[^"]*"[^>]*>[\s\S]*?<\/figure>/gi, '');
      const withoutImgs = withoutFigures.replace(/<img\b[^>]*>/gi, '').trim();
      return { cleanHtml: withoutImgs, cleanFeaturedUrl: null };
    }

    const previewUrls = new Set<string>();
    for (const img of matchedImages) {
      if (img?.isPreviewOnly) {
        if (img.selectedAsset?.previewUrl) previewUrls.add(img.selectedAsset.previewUrl);
        if (img.selectedAsset?.downloadUrl) previewUrls.add(img.selectedAsset.downloadUrl);
      }
    }

    const isPreviewUrl = (url: string | null | undefined): boolean => {
      if (!url) return false;
      if (url.includes('envatousercontent.com')) return true;
      return previewUrls.has(url);
    };

    const cleanFeaturedUrl = isPreviewUrl(featuredMediaUrl) ? null : featuredMediaUrl;

    let cleanHtml = html.replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/gi, (block) => {
      if (block.includes('envatousercontent.com')) return '';
      for (const u of previewUrls) {
        if (u && block.includes(u)) return '';
      }
      return block;
    });

    cleanHtml = cleanHtml.replace(/<img\b[^>]*>/gi, (tag) => {
      if (tag.includes('envatousercontent.com')) return '';
      for (const u of previewUrls) {
        if (u && tag.includes(u)) return '';
      }
      return tag;
    });

    return { cleanHtml: cleanHtml.trim(), cleanFeaturedUrl };
  }

  /**
   * Uploads a user-provided licensed image file directly to WordPress Media Library
   * and replaces the placeholder preview URL in the draft.
   */
  async uploadArticleMedia(
    id: string,
    file: { buffer: Buffer; mimetype: string; originalname: string },
    placeholderId?: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('Image file is required.');
    }

    const article = await this.prisma.contentSnapshot.findUnique({
      where: { id },
      include: { contentType: true },
    });
    if (!article) {
      throw new NotFoundException(`Article with ID ${id} not found`);
    }

    const originalData: any = article.originalData || {};
    const matchedImages: any[] = Array.isArray(originalData.matchedImages)
      ? [...originalData.matchedImages]
      : [];

    const targetIndex = placeholderId
      ? matchedImages.findIndex((img) => img.placeholderId === placeholderId)
      : 0;

    if (placeholderId && targetIndex === -1 && matchedImages.length > 0) {
      throw new NotFoundException(`Placeholder "${placeholderId}" not found on this article.`);
    }

    const targetPlaceholder = targetIndex >= 0 ? matchedImages[targetIndex] : null;
    const isFeaturedSlot =
      !targetPlaceholder || targetPlaceholder.position === 'featured_hero';

    const { siteUrl, authHeader, isPluginOutbound } = await this.getWpAuth(article.websiteId);
    let uploaded: { id: number; sourceUrl: string } | null = null;

    if (isPluginOutbound) {
      const relayUrl = this.saveRelayMedia(file.buffer, file.originalname || 'image.jpg');
      uploaded = { id: 0, sourceUrl: relayUrl };
    } else {
      uploaded = await this.wpPublisherService.uploadMediaBuffer(
        siteUrl,
        authHeader,
        file.buffer,
        file.mimetype || 'image/jpeg',
        article.title,
        targetPlaceholder?.altText || article.title,
        file.originalname,
      );
    }

    if (!uploaded || !uploaded.sourceUrl) {
      throw new BadRequestException('Failed to upload image to WordPress Media Library.');
    }

    const oldUrl = targetPlaceholder?.selectedAsset?.downloadUrl || targetPlaceholder?.selectedAsset?.previewUrl;
    let { updatedContent, updatedFeatured } = this.replaceImageReferences(
      article.rawContent,
      article.featuredMediaUrl,
      isFeaturedSlot,
      oldUrl,
      uploaded.sourceUrl,
    );

    const blueprint = (article.contentType?.schema as any)?._layoutBlueprint;
    const needsInContent =
      !isFeaturedSlot || Boolean(blueprint?.hasSamplePost && blueprint.featuredImageRenderedInTemplate === false);
    if (needsInContent && !updatedContent.includes(uploaded.sourceUrl)) {
      updatedContent = this.injectImagesIntoHtml(
        updatedContent,
        [
          {
            ...(targetPlaceholder || { placeholderId: 'featured_hero', position: 'featured_hero' }),
            selectedAsset: { downloadUrl: uploaded.sourceUrl, title: file.originalname || article.title },
          },
        ],
        true,
      );
    }

    // Map uploaded WordPress Media ID to ACF image field if the post type uses ACF image fields
    let updatedCustomFields = (article.customFields as Record<string, any>) || {};
    const acfImageFields: string[] = Array.isArray(blueprint?.acfImageFields)
      ? blueprint.acfImageFields
      : [];
    if (acfImageFields.length > 0) {
      const acfFieldIdx = targetIndex >= 0 && targetIndex < acfImageFields.length ? targetIndex : 0;
      const targetAcfField = acfImageFields[acfFieldIdx];
      if (targetAcfField) {
        updatedCustomFields = {
          ...updatedCustomFields,
          [targetAcfField]: /gallery/i.test(targetAcfField) ? [uploaded.id] : uploaded.id,
        };
      }
    }

    if (targetPlaceholder) {
      matchedImages[targetIndex] = {
        ...targetPlaceholder,
        isPreviewOnly: false,
        selectedAsset: {
          id: `wp-${uploaded.id}`,
          title: file.originalname || article.title,
          previewUrl: uploaded.sourceUrl,
          sourceUrl: uploaded.sourceUrl,
          downloadUrl: uploaded.sourceUrl,
          author: 'Uploaded (Licensed)',
          isLicensed: true,
          provider: 'wordpress',
        },
      };
    }

    await this.prisma.contentSnapshot.update({
      where: { id },
      data: {
        rawContent: updatedContent,
        featuredMediaUrl: updatedFeatured,
        featuredMediaId: isFeaturedSlot ? uploaded.id : article.featuredMediaId,
        customFields: updatedCustomFields,
        originalData: {
          ...originalData,
          matchedImages,
        } as any,
      },
    });

    return {
      id: article.id,
      placeholderId: targetPlaceholder?.placeholderId || 'featured_hero',
      wpMediaId: uploaded.id,
      mediaUrl: uploaded.sourceUrl,
      isPreviewOnly: false,
      images: matchedImages,
    };
  }

  /**
   * Swaps the selected image for a placeholder from its returned alternative options.
   */
  async selectArticleMedia(id: string, placeholderId: string, assetId: string) {
    const article = await this.prisma.contentSnapshot.findUnique({
      where: { id },
      include: { contentType: true },
    });
    if (!article) {
      throw new NotFoundException(`Article with ID ${id} not found`);
    }

    const originalData: any = article.originalData || {};
    const matchedImages: any[] = Array.isArray(originalData.matchedImages)
      ? [...originalData.matchedImages]
      : [];

    const targetIndex = matchedImages.findIndex((img) => img.placeholderId === placeholderId);
    if (targetIndex === -1) {
      throw new NotFoundException(`Placeholder "${placeholderId}" not found on this article.`);
    }

    const target = matchedImages[targetIndex];
    const allOptions = [target.selectedAsset, ...(target.alternativeOptions || [])].filter(Boolean);
    const chosen = allOptions.find((opt: any) => String(opt.id) === String(assetId));
    if (!chosen) {
      throw new NotFoundException(`Asset "${assetId}" not found for placeholder "${placeholderId}".`);
    }

    const oldUrl = target.selectedAsset?.downloadUrl || target.selectedAsset?.previewUrl;
    const newUrl = chosen.downloadUrl || chosen.previewUrl;
    const isFeaturedSlot = target.position === 'featured_hero';

    const { updatedContent, updatedFeatured } = this.replaceImageReferences(
      article.rawContent,
      article.featuredMediaUrl,
      isFeaturedSlot,
      oldUrl,
      newUrl,
    );

    const remainingAlternatives = allOptions.filter((opt: any) => String(opt.id) !== String(assetId));
    matchedImages[targetIndex] = {
      ...target,
      isPreviewOnly: !chosen.isLicensed && chosen.provider === 'envato',
      selectedAsset: chosen,
      alternativeOptions: remainingAlternatives,
    };

    await this.prisma.contentSnapshot.update({
      where: { id },
      data: {
        rawContent: updatedContent,
        featuredMediaUrl: updatedFeatured,
        featuredMediaId: isFeaturedSlot ? null : article.featuredMediaId,
        originalData: {
          ...originalData,
          matchedImages,
        } as any,
      },
    });

    return {
      id: article.id,
      placeholderId,
      selectedAsset: chosen,
      featuredMediaUrl: updatedFeatured,
      images: matchedImages,
    };
  }

  /**
   * Re-searches Envato for a specific placeholder using a custom keyword query.
   */
  async searchArticleMedia(id: string, placeholderId: string, query: string) {
    if (!query || query.trim().length < 2) {
      throw new BadRequestException('A search query of at least 2 characters is required.');
    }

    const article = await this.prisma.contentSnapshot.findUnique({
      where: { id },
      include: { contentType: true },
    });
    if (!article) {
      throw new NotFoundException(`Article with ID ${id} not found`);
    }

    const originalData: any = article.originalData || {};
    const matchedImages: any[] = Array.isArray(originalData.matchedImages)
      ? [...originalData.matchedImages]
      : [];

    const targetIndex = matchedImages.findIndex((img) => img.placeholderId === placeholderId);
    if (targetIndex === -1) {
      throw new NotFoundException(`Placeholder "${placeholderId}" not found on this article.`);
    }

    const assets = await this.mediaDiscoveryService.searchCustomAssets(query.trim(), 4);
    if (!assets || assets.length === 0) {
      return {
        id: article.id,
        placeholderId,
        query: query.trim(),
        found: 0,
        images: matchedImages,
      };
    }

    const target = matchedImages[targetIndex];
    const oldUrl = target.selectedAsset?.downloadUrl || target.selectedAsset?.previewUrl;
    const selectedAsset = assets[0];
    const newUrl = selectedAsset.downloadUrl || selectedAsset.previewUrl;
    const isFeaturedSlot = target.position === 'featured_hero';

    const { updatedContent, updatedFeatured } = this.replaceImageReferences(
      article.rawContent,
      article.featuredMediaUrl,
      isFeaturedSlot,
      oldUrl,
      newUrl,
    );

    matchedImages[targetIndex] = {
      ...target,
      recommendedSearch: query.trim(),
      elementsSearchUrl:
        selectedAsset.elementsSearchUrl ||
        `https://elements.envato.com/photos/${encodeURIComponent(query.trim())}`,
      isPreviewOnly: !selectedAsset.isLicensed && selectedAsset.provider === 'envato',
      selectedAsset,
      alternativeOptions: assets.slice(1),
    };

    await this.prisma.contentSnapshot.update({
      where: { id },
      data: {
        rawContent: updatedContent,
        featuredMediaUrl: updatedFeatured,
        featuredMediaId: isFeaturedSlot ? null : article.featuredMediaId,
        originalData: {
          ...originalData,
          matchedImages,
        } as any,
      },
    });

    return {
      id: article.id,
      placeholderId,
      query: query.trim(),
      found: assets.length,
      featuredMediaUrl: updatedFeatured,
      images: matchedImages,
    };
  }

  /**
   * Deletes an article from the platform and optionally trashes/deletes it on WordPress.
   */
  async deleteArticle(id: string, force = false) {
    const article = await this.prisma.contentSnapshot.findUnique({
      where: { id },
      include: {
        contentType: true,
        website: true,
      },
    });

    if (!article) {
      throw new NotFoundException(`Article with ID ${id} not found`);
    }

    let wpDeleted = false;
    // If post was pushed to WordPress, trash or permanently delete it on WordPress
    if (article.wpPostId) {
      try {
        const { siteUrl, authHeader, isPluginOutbound } = await this.getWpAuth(article.websiteId);
        if (isPluginOutbound) {
          const orig: any = article.originalData || {};
          await this.prisma.contentSnapshot.update({
            where: { id },
            data: {
              workflowStatus: WorkflowStatus.PUBLISHING,
              originalData: {
                ...orig,
                pendingPluginAction: { action: 'delete', force, queuedAt: new Date().toISOString() },
              } as any,
            },
          });
          return {
            success: true,
            id,
            wpPostId: article.wpPostId,
            wpDeleted: false,
            queuedForPluginSync: true,
            message: 'Delete queued for WordPress plugin sync.',
          };
        }

        await this.wpPublisherService.deletePost(
          siteUrl,
          authHeader,
          article.contentType.restNamespace,
          article.contentType.restBase,
          article.wpPostId,
          force,
        );
        wpDeleted = true;
      } catch (err: any) {
        this.logger.warn(
          `Failed to delete WordPress post #${article.wpPostId}: ${err.message}. Proceeding with local removal.`,
        );
      }
    }

    // Delete local draft from PostgreSQL
    await this.prisma.contentSnapshot.delete({
      where: { id },
    });

    return {
      success: true,
      id,
      wpPostId: article.wpPostId,
      wpDeleted,
      message: article.wpPostId
        ? `Article deleted from local platform and ${force ? 'permanently deleted' : 'moved to trash'} on WordPress.`
        : 'Draft article deleted successfully.',
    };
  }
}
