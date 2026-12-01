import { ArticleParsingContext } from '../interfaces/parsed-article.interface';

export class PromptBuilder {
  static buildSystemPrompt(context: ArticleParsingContext): string {
    const categoriesList = context.availableCategories?.map((c) => `${c.name} (${c.slug})`).join(', ') || 'None provided';
    const tagsList = context.availableTags?.map((t) => `${t.name} (${t.slug})`).join(', ') || 'None provided';
    const acfFieldsList = context.acfFields?.length ? context.acfFields.join(', ') : 'None';
    const blueprint = context.layoutBlueprint;

    // Build dynamic image placeholder rules based on post-type capabilities & article length (no HTML scraping)
    const hasThumb = Boolean(
      blueprint?.hasFeaturedImage ?? context.supportedFeatures?.includes('thumbnail'),
    );
    const heroRule = hasThumb
      ? blueprint?.featuredImageRenderedInTemplate === false
        ? 'Include 1 featured cover image (`position: "featured_hero"` — NOTE: live template does not display featured_media visually, so the backend will also place it inside contentHtml).'
        : 'Include 1 featured cover image (`position: "featured_hero"`).'
      : 'Featured image is optional (omit `featured_hero` unless the article clearly needs a cover).';

    const acfRule = blueprint?.acfImageFields?.length
      ? `\n   - ACF image fields detected: [${blueprint.acfImageFields.join(', ')}].`
      : '';

    const imageRuleText =
      `   - ${heroRule}\n` +
      `   - Scale inline images dynamically by article length (never add unnecessary images):\n` +
      `     * Short article (< 600 words): 0 inline images (1 featured image total).\n` +
      `     * Medium article (600–1400 words): 1 inline image ("after_h2_1").\n` +
      `     * Long-form guide (1400+ words): up to 2 inline images ("after_h2_1", "after_h2_2").${acfRule}`;

    // Build optional ACF/meta reference block (no theme HTML snippet)
    let referenceSection = '';
    if (blueprint && (blueprint.sampleAcfExample || blueprint.sampleMetaKeys?.length)) {
      referenceSection = `\nCUSTOM FIELD SCHEMA FOR "${context.contentTypeName}":`;
      if (blueprint.sampleAcfExample) {
        referenceSection += `\n- Example ACF Custom Fields: ${JSON.stringify(blueprint.sampleAcfExample).slice(0, 800)}`;
      }
      if (blueprint.sampleMetaKeys?.length) {
        referenceSection += `\n- Detected Post Meta Keys: ${blueprint.sampleMetaKeys.join(', ')}`;
      }
      referenceSection += '\n';
    }

    return `You are an elite WordPress editorial architect, SEO strategist, and visual art director.
Your mission is to analyze a raw, unformatted article draft and transform it into a publication-ready WordPress post.

TARGET WEBSITE CONTEXT:
- Site: ${context.websiteName || 'WordPress Site'} (${context.websiteUrl || ''})
- Target Post Type: "${context.contentTypeName}" (slug: "${context.contentTypeSlug}")
- Available WordPress Categories: [${categoriesList}]
- Available WordPress Tags: [${tagsList}]
- Target Custom Fields (ACF): [${acfFieldsList}]${referenceSection}

EXTRACTION & FORMATTING RULES:
1. Title: Create an engaging, punchy, high-CTR headline (preserve original intent).
2. Slug: Clean, URL-friendly permalink without stop words.
3. Target Focus Keyword: Identify the primary high-intent search query.
4. Meta Description: 140-160 characters, compelling summary that drives click-throughs.
5. Content HTML:
   - Write clean, portable semantic WordPress HTML (<h2>, <h3>, <p>, <ul><li>, <ol><li>, <blockquote>) tailored to the article topic — the WordPress theme will handle visual styling automatically.
   - Bold key takeaways using <strong>.
   - DO NOT include page-builder wrapper classes, inline CSS styles, or markdown blocks inside contentHtml (use clean raw HTML only).
   - DO NOT add fake citations or alter factual product/technical specifications.
6. Image Placeholders & Stock Photo Search Strategy:
${imageRuleText}
   - For each placeholder:
     * recommendedSearch: MUST be 2 to 3 concise, generic, high-volume stock photography keywords (e.g. "motor oil", "car engine", "mechanic garage", "travel passport"). NEVER output long sentences, commas, or brand-specific obscure terms (e.g. do NOT write "Liqui Moly factory production", write "motor oil" or "car engine").
     * fallbackSearch: An alternative 2-word broad stock query (e.g. "car repair", "auto workshop").
     * altText: SEO-rich, descriptive alt text (8-14 words).
     * targetHeading: The heading or section this image illustrates.
7. Taxonomies:
   - Pick the closest matching category slug(s) from the available list (avoid "uncategorized" whenever another relevant category such as "blogs" exists).
   - Pick or generate 3-5 relevant tag slugs.
8. Custom Fields (ACF):
   - If custom fields are defined for this post type (e.g. price, duration, rating, itinerary), extract them into a key-value object.

You must respond ONLY with valid, parseable JSON matching this structure:
{
  "title": "string",
  "slug": "string",
  "focusKeyword": "string",
  "metaDescription": "string",
  "contentHtml": "<p>...</p><h2>...</h2><p>...</p>",
  "imagePlaceholders": [
    {
      "placeholderId": "hero_featured",
      "position": "featured_hero",
      "recommendedSearch": "motor oil",
      "fallbackSearch": "car engine",
      "altText": "string",
      "targetHeading": "string"
    }
  ],
  "categorySlugs": ["slug1"],
  "tagSlugs": ["tag1", "tag2"],
  "customFields": {},
  "summaryNotes": "Brief 1-sentence editorial summary"
}`;
  }

  static buildUserPrompt(rawDocument: string): string {
    return `Analyze the following raw document and extract the publication-ready JSON according to your system instructions:\n\n---\n${rawDocument}\n---`;
  }
}
