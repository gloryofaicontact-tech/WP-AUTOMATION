import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsArray,
  MaxLength,
} from 'class-validator';

export class PluginConnectDto {
  @IsString()
  @IsNotEmpty()
  connectToken!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  url!: string;

  @IsString()
  @IsOptional()
  @MaxLength(200)
  name?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  username!: string;

  @IsString()
  @IsNotEmpty()
  applicationPassword!: string;

  @IsString()
  @IsOptional()
  siteSecret?: string;

  @IsArray()
  @IsOptional()
  contentTypes?: Array<{
    slug: string;
    name: string;
    description?: string;
    restNamespace?: string;
    restBase?: string;
    hierarchical?: boolean;
    supports?: Record<string, any>;
    taxonomies?: any[];
    layoutBlueprint?: Record<string, any>;
    recentPosts?: Array<Record<string, any>>;
  }>;
}

export class PluginSyncPullDto {
  @IsString()
  @IsNotEmpty()
  websiteId!: string;

  @IsString()
  @IsNotEmpty()
  siteSecret!: string;

  @IsOptional()
  recentPostsByType?: Record<string, Array<Record<string, any>>>;
}

export class PluginSyncAckDto {
  @IsString()
  @IsNotEmpty()
  websiteId!: string;

  @IsString()
  @IsNotEmpty()
  siteSecret!: string;

  @IsArray()
  results!: Array<{
    articleId: string;
    success: boolean;
    wpPostId?: number;
    wpUrl?: string;
    wpStatus?: string;
    error?: string;
  }>;
}
