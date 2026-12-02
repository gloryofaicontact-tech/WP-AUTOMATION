import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { createReadStream } from 'fs';
import { WpConnectorService } from './wp-connector.service';
import {
  PluginConnectDto,
  PluginSyncPullDto,
  PluginSyncAckDto,
} from './dto/plugin-connect.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequestUser } from '../../common/interfaces/request-user.interface';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { UserRole } from '@prisma/client';

@Controller('wp-connector')
@UseGuards(JwtAuthGuard, RolesGuard)
export class WpConnectorController {
  constructor(private readonly wpConnectorService: WpConnectorService) {}

  @Post('token')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('WordPress connect token generated successfully')
  async generateConnectToken(@CurrentUser() user: RequestUser) {
    return this.wpConnectorService.createConnectToken(user.id);
  }

  @Post('connect')
  @Public()
  @HttpCode(HttpStatus.CREATED)
  @ResponseMessage('WordPress site connected via plugin successfully')
  async connectFromPlugin(@Body() dto: PluginConnectDto) {
    return this.wpConnectorService.connectFromPlugin(dto);
  }

  /**
   * Outbound sync endpoint polled by Cloudflare-protected WordPress sites.
   */
  @Post('sync')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Pending sync jobs retrieved successfully')
  async pullSyncJobs(@Body() dto: PluginSyncPullDto) {
    return this.wpConnectorService.pullPendingJobs(dto);
  }

  /**
   * WordPress plugin acknowledges completed sync jobs.
   */
  @Post('sync/ack')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Sync results acknowledged successfully')
  async ackSyncJobs(@Body() dto: PluginSyncAckDto) {
    return this.wpConnectorService.ackSyncJobs(dto);
  }

  /**
   * Serves relay-uploaded licensed images to Cloudflare-protected WordPress sites.
   */
  @Get('media/:filename')
  @Public()
  async getRelayMedia(@Param('filename') filename: string, @Res() res: Response) {
    const filePath = this.wpConnectorService.getRelayMediaPath(filename);
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    const mimeMap: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
      svg: 'image/svg+xml',
    };
    res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    createReadStream(filePath).pipe(res);
  }

  @Get('plugin/download')
  @Public()
  async downloadPlugin(@Res() res: Response) {
    const zipPath = this.wpConnectorService.getPluginZipPath();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="wp-automation-connector.zip"',
    );
    createReadStream(zipPath).pipe(res);
  }
}
