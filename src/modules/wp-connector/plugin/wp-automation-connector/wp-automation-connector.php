<?php
/**
 * Plugin Name: WP-Automation Connector
 * Description: One-click connection & outbound sync between your WordPress site and WP-Automation (works even behind strict Cloudflare / firewalls).
 * Version: 1.1.4
 * Author: WP-Automation
 * License: GPLv2 or later
 */

if (!defined('ABSPATH')) {
    exit;
}

class WP_Automation_Connector {
    const OPTION_KEY    = 'wp_automation_connector_status';
    const CRON_HOOK     = 'wp_automation_outbound_sync_event';
    const MENU_SLUG     = 'wp-automation-connector';

    public static function init() {
        add_action('admin_menu', [__CLASS__, 'register_menu']);
        add_action('admin_post_wp_automation_connect', [__CLASS__, 'handle_connect']);
        add_action('admin_post_wp_automation_sync_now', [__CLASS__, 'handle_sync_now']);
        add_filter('cron_schedules', [__CLASS__, 'register_cron_interval']);
        add_action(self::CRON_HOOK, [__CLASS__, 'run_sync']);

        if (!wp_next_scheduled(self::CRON_HOOK)) {
            wp_schedule_event(time() + 30, 'wpa_every_minute', self::CRON_HOOK);
        }
    }

    public static function register_cron_interval($schedules) {
        $schedules['wpa_every_minute'] = [
            'interval' => 60,
            'display'  => 'Every 1 Minute (WP-Automation Sync)',
        ];
        return $schedules;
    }

    public static function register_menu() {
        add_options_page(
            'WP-Automation Connector',
            'WP-Automation',
            'manage_options',
            self::MENU_SLUG,
            [__CLASS__, 'render_settings_page']
        );
    }

    private static function is_excluded_post_type($slug, $pt = null) {
        $s = strtolower((string) $slug);
        $excluded = [
            'page', 'attachment', 'revision', 'nav_menu_item', 'custom_css',
            'customize_changeset', 'oembed_cache', 'user_request', 'action_monitor',
            'feedback', 'jet-engine', 'elementor_library',
        ];
        if (in_array($s, $excluded, true)) {
            return true;
        }
        $prefixes = [
            'wp_', 'jp_', 'jetpack_', 'elementor', 'e-', 'et_', 'fl-',
            'jltma_', 'master_', 'mastermega_', 'xpro_', 'acf-', 'jet-',
            'srfm_', 'rm_', 'yoast_', 'aioseo_',
        ];
        foreach ($prefixes as $prefix) {
            if (strpos($s, $prefix) === 0) {
                return true;
            }
        }
        $substrings = ['template', 'popup', 'form', 'submission', '_log', 'order', 'payment', 'invoice', 'transaction'];
        foreach ($substrings as $sub) {
            if (strpos($s, $sub) !== false) {
                return true;
            }
        }
        if ($pt && isset($pt->show_in_rest) && $pt->show_in_rest === false) {
            return true;
        }
        return false;
    }

    /**
     * Collects public post types, taxonomies/terms, and sample post layout locally inside WordPress
     * so Cloudflare-protected sites can register everything outbound in one call.
     */
    private static function collect_site_discovery() {
        $post_types = get_post_types(['public' => true, 'show_in_rest' => true], 'objects');
        $result     = [];

        foreach ($post_types as $slug => $pt) {
            if (self::is_excluded_post_type($slug, $pt)) {
                continue;
            }

            $taxonomies = [];
            foreach (get_object_taxonomies($slug, 'objects') as $tax_slug => $tax) {
                if (empty($tax->show_in_rest)) {
                    continue;
                }
                $terms = get_terms([
                    'taxonomy'   => $tax_slug,
                    'hide_empty' => false,
                    'number'     => 30,
                ]);
                $term_list = [];
                if (!is_wp_error($terms) && is_array($terms)) {
                    foreach ($terms as $t) {
                        $term_list[] = [
                            'id'   => (int) $t->term_id,
                            'name' => $t->name,
                            'slug' => $t->slug,
                        ];
                    }
                }
                $taxonomies[] = [
                    'slug'         => $tax_slug,
                    'name'         => $tax->label ?: $tax_slug,
                    'restBase'     => $tax->rest_base ?: $tax_slug,
                    'restNamespace'=> $tax->rest_namespace ?: 'wp/v2',
                    'hierarchical' => (bool) $tax->hierarchical,
                    'terms'        => $term_list,
                ];
            }

            // Lightweight capability & ACF schema inspection (no theme HTML or image-count scraping)
            $samples = get_posts([
                'post_type'      => $slug,
                'post_status'    => 'publish',
                'posts_per_page' => 1,
            ]);

            $blueprint = [
                'hasSamplePost'                   => !empty($samples),
                'hasFeaturedImage'                => post_type_supports($slug, 'thumbnail'),
                'featuredImageRenderedInTemplate' => post_type_supports($slug, 'thumbnail'),
                'inlineImageCount'                => 0,
                'acfImageFields'                  => [],
                'sampleHeadings'                  => [],
                'sampleHtmlSnippet'               => '',
                'sampleAcfExample'                => null,
                'sampleMetaKeys'                  => [],
            ];

            if (!empty($samples) && function_exists('get_fields')) {
                $sample = $samples[0];
                $fields = get_fields($sample->ID);
                if (is_array($fields) && !empty($fields)) {
                    $acf_images = [];
                    foreach ($fields as $fk => $fv) {
                        if (preg_match('/(image|photo|gallery|banner|cover|thumb)/i', $fk)) {
                            $acf_images[] = $fk;
                        }
                    }
                    $blueprint['acfImageFields']   = $acf_images;
                    $blueprint['sampleAcfExample'] = $fields;
                }
            }

            $supports = [];
            foreach (['title', 'editor', 'author', 'thumbnail', 'excerpt', 'custom-fields'] as $feat) {
                if (post_type_supports($slug, $feat)) {
                    $supports[$feat] = true;
                }
            }

            $result[] = [
                'slug'            => $slug,
                'name'            => $pt->label ?: $slug,
                'description'     => $pt->description ?: '',
                'restNamespace'   => $pt->rest_namespace ?: 'wp/v2',
                'restBase'        => $pt->rest_base ?: $slug,
                'hierarchical'    => (bool) $pt->hierarchical,
                'supports'        => $supports,
                'taxonomies'      => $taxonomies,
                'layoutBlueprint' => $blueprint,
                'recentPosts'     => self::collect_recent_posts($slug, 30),
            ];
        }

        usort($result, function ($a, $b) {
            if ($a['slug'] === 'post' && $b['slug'] !== 'post') return -1;
            if ($b['slug'] === 'post' && $a['slug'] !== 'post') return 1;
            return strcasecmp($a['name'], $b['name']);
        });

        return $result;
    }

    private static function collect_recent_posts($post_type, $limit = 30) {
        $posts = get_posts([
            'post_type'      => $post_type,
            'post_status'    => ['publish', 'draft', 'pending', 'future'],
            'posts_per_page' => $limit,
            'orderby'        => 'date',
            'order'          => 'DESC',
        ]);

        $items = [];
        foreach ($posts as $p) {
            $thumb_id  = get_post_thumbnail_id($p->ID);
            $thumb_url = $thumb_id ? wp_get_attachment_url($thumb_id) : '';
            $thumb_alt = $thumb_id ? get_post_meta($thumb_id, '_wp_attachment_image_alt', true) : '';
            $author    = get_userdata($p->post_author);
            $acf       = function_exists('get_fields') ? get_fields($p->ID) : null;

            $items[] = [
                'id'            => (int) $p->ID,
                'slug'          => $p->post_name,
                'title'         => html_entity_decode(get_the_title($p->ID), ENT_QUOTES, 'UTF-8'),
                'status'        => $p->post_status,
                'content'       => $p->post_content,
                'excerpt'       => $p->post_excerpt ?: wp_trim_words(wp_strip_all_tags($p->post_content), 30),
                'date'          => $p->post_date_gmt ?: $p->post_date,
                'modified'      => $p->post_modified_gmt ?: $p->post_modified,
                'link'          => get_permalink($p->ID),
                'featuredMedia' => $thumb_url ? [
                    'id'        => (int) $thumb_id,
                    'sourceUrl' => $thumb_url,
                    'altText'   => $thumb_alt ?: '',
                ] : null,
                'author'        => $author ? [
                    'id'   => (int) $author->ID,
                    'name' => $author->display_name,
                ] : null,
                'categories'    => self::collect_post_terms($p->ID, 'category'),
                'tags'          => self::collect_post_terms($p->ID, 'post_tag'),
                'acf'           => is_array($acf) ? $acf : null,
            ];
        }

        return $items;
    }

    private static function collect_post_terms($post_id, $taxonomy) {
        if (!taxonomy_exists($taxonomy)) {
            return [];
        }
        $terms = wp_get_post_terms($post_id, $taxonomy);
        if (is_wp_error($terms) || !is_array($terms)) {
            return [];
        }
        return array_values(array_map(function ($t) {
            return [
                'id'   => (int) $t->term_id,
                'name' => $t->name,
                'slug' => $t->slug,
            ];
        }, $terms));
    }

    private static function collect_recent_posts_by_type($limit = 30) {
        $post_types = get_post_types(['public' => true], 'objects');
        $map = [];
        foreach ($post_types as $slug => $pt) {
            if (self::is_excluded_post_type($slug, $pt)) {
                continue;
            }
            $map[$slug] = self::collect_recent_posts($slug, $limit);
        }
        return $map;
    }

    public static function render_settings_page() {
        if (!current_user_can('manage_options')) {
            return;
        }

        $prefill_token = isset($_GET['token']) ? sanitize_text_field(wp_unslash($_GET['token'])) : '';
        $prefill_api   = isset($_GET['api']) ? esc_url_raw(wp_unslash($_GET['api'])) : 'https://api.quicksite.asia/api/v1/wp-connector/connect';
        $status        = get_option(self::OPTION_KEY, []);
        $notice        = isset($_GET['wpa_msg']) ? sanitize_text_field(wp_unslash($_GET['wpa_msg'])) : '';
        $notice_type   = isset($_GET['wpa_type']) ? sanitize_text_field(wp_unslash($_GET['wpa_type'])) : 'info';
        ?>
        <div class="wrap">
            <h1>WP-Automation Connector</h1>
            <p>Connect this WordPress site to WP-Automation (supports Cloudflare-protected sites via Outbound Sync).</p>

            <?php if ($notice) : ?>
                <div class="notice notice-<?php echo esc_attr($notice_type); ?> is-dismissible">
                    <p><?php echo esc_html($notice); ?></p>
                </div>
            <?php endif; ?>

            <?php if (!empty($status['connected'])) : ?>
                <div class="card" style="max-width:620px;padding:16px 20px;margin-top:16px;border-left:4px solid #10b981;">
                    <h2 style="margin-top:0;color:#047857;">Connected to WP-Automation</h2>
                    <p><strong>Mode:</strong> <?php echo esc_html($status['mode'] ?? 'direct'); ?></p>
                    <p><strong>Website ID:</strong> <code><?php echo esc_html($status['websiteId'] ?? ''); ?></code></p>
                    <p><strong>Last Sync:</strong> <?php echo esc_html($status['lastSyncAt'] ?? ($status['connectedAt'] ?? 'Never')); ?></p>

                    <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>" style="margin-top:12px;">
                        <?php wp_nonce_field('wp_automation_sync_nonce'); ?>
                        <input type="hidden" name="action" value="wp_automation_sync_now" />
                        <button type="submit" class="button button-secondary">Sync Pending Posts Now</button>
                    </form>
                </div>
            <?php endif; ?>

            <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>" style="max-width:620px;margin-top:20px;background:#fff;padding:20px;border:1px solid #dcdcde;border-radius:6px;">
                <?php wp_nonce_field('wp_automation_connect_nonce'); ?>
                <input type="hidden" name="action" value="wp_automation_connect" />

                <table class="form-table" role="presentation">
                    <tr>
                        <th scope="row"><label for="wpa_connect_endpoint">WP-Automation API Endpoint</label></th>
                        <td>
                            <input name="connect_endpoint" id="wpa_connect_endpoint" type="url" class="regular-text" style="width:100%;" value="<?php echo esc_attr($prefill_api); ?>" required />
                        </td>
                    </tr>
                    <tr>
                        <th scope="row"><label for="wpa_connect_token">One-Time Connect Token</label></th>
                        <td>
                            <textarea name="connect_token" id="wpa_connect_token" rows="3" class="large-text code" placeholder="Paste your 10-minute Connect Token from WP-Automation..." required><?php echo esc_textarea($prefill_token); ?></textarea>
                        </td>
                    </tr>
                </table>

                <p class="submit">
                    <button type="submit" class="button button-primary button-hero">
                        <?php echo !empty($status['connected']) ? 'Reconnect This Site' : 'Connect This Site'; ?>
                    </button>
                </p>
            </form>
        </div>
        <?php
    }

    public static function handle_connect() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }
        check_admin_referer('wp_automation_connect_nonce');

        $connect_token    = isset($_POST['connect_token']) ? sanitize_text_field(wp_unslash($_POST['connect_token'])) : '';
        $connect_endpoint = isset($_POST['connect_endpoint']) ? esc_url_raw(wp_unslash($_POST['connect_endpoint'])) : '';

        if (empty($connect_token) || empty($connect_endpoint)) {
            self::redirect_with_message('Connect Token and API Endpoint are required.', 'error');
        }

        $current_user = wp_get_current_user();
        $app_password = 'not-used';
        if (class_exists('WP_Application_Passwords') && wp_is_application_passwords_available()) {
            $created = WP_Application_Passwords::create_new_application_password($current_user->ID, ['name' => 'WP-Automation (' . gmdate('Y-m-d H:i') . ')']);
            if (!is_wp_error($created) && !empty($created[0])) {
                $app_password = $created[0];
            }
        }

        $site_secret   = wp_generate_password(40, false, false);
        $content_types = self::collect_site_discovery();

        $payload = [
            'connectToken'        => $connect_token,
            'url'                 => get_site_url(),
            'name'                => get_bloginfo('name'),
            'username'            => $current_user->user_login,
            'applicationPassword' => $app_password,
            'siteSecret'          => $site_secret,
            'contentTypes'        => $content_types,
        ];

        $response = wp_remote_post($connect_endpoint, [
            'headers' => ['Content-Type' => 'application/json'],
            'body'    => wp_json_encode($payload),
            'timeout' => 45,
        ]);

        if (is_wp_error($response)) {
            self::redirect_with_message('Connection failed: ' . $response->get_error_message(), 'error');
        }

        $code = wp_remote_retrieve_response_code($response);
        $body = json_decode(wp_remote_retrieve_body($response), true);

        if ($code < 200 || $code >= 300) {
            $err = $body['message'] ?? ('HTTP ' . $code);
            if (is_array($err)) {
                $err = implode(', ', $err);
            }
            self::redirect_with_message('WP-Automation rejected connection: ' . $err, 'error');
        }

        $data     = $body['data'] ?? $body;
        $base_api = preg_replace('/\/wp-connector\/connect\/?$/', '', $connect_endpoint);

        update_option(self::OPTION_KEY, [
            'connected'    => true,
            'mode'         => $data['mode'] ?? 'direct',
            'websiteId'    => $data['websiteId'] ?? '',
            'siteSecret'   => $site_secret,
            'apiBase'      => $base_api,
            'username'     => $current_user->user_login,
            'connectedAt'  => gmdate('Y-m-d H:i:s') . ' UTC',
        ]);

        self::redirect_with_message('Site connected (' . ($data['mode'] ?? 'direct') . ')! Discovered ' . ($data['discoveredContentTypes'] ?? 0) . ' content types.', 'success');
    }

    public static function handle_sync_now() {
        if (!current_user_can('manage_options')) {
            wp_die('Unauthorized');
        }
        check_admin_referer('wp_automation_sync_nonce');
        $count = self::run_sync();
        self::redirect_with_message('Sync complete. Processed ' . $count . ' job(s).', 'success');
    }

    public static function run_sync() {
        $status = get_option(self::OPTION_KEY, []);
        if (empty($status['connected']) || empty($status['websiteId']) || empty($status['siteSecret']) || empty($status['apiBase'])) {
            return 0;
        }

        $sync_url = rtrim($status['apiBase'], '/') . '/wp-connector/sync';
        $ack_url  = rtrim($status['apiBase'], '/') . '/wp-connector/sync/ack';

        $res = wp_remote_post($sync_url, [
            'headers' => ['Content-Type' => 'application/json'],
            'body'    => wp_json_encode([
                'websiteId'         => $status['websiteId'],
                'siteSecret'        => $status['siteSecret'],
                'recentPostsByType' => self::collect_recent_posts_by_type(30),
            ]),
            'timeout' => 30,
        ]);

        if (is_wp_error($res) || wp_remote_retrieve_response_code($res) >= 300) {
            return 0;
        }

        $body = json_decode(wp_remote_retrieve_body($res), true);
        $data = $body['data'] ?? $body;
        $jobs = $data['jobs'] ?? [];
        if (empty($jobs)) {
            $status['lastSyncAt'] = gmdate('Y-m-d H:i:s') . ' UTC';
            update_option(self::OPTION_KEY, $status);
            return 0;
        }

        require_once ABSPATH . 'wp-admin/includes/media.php';
        require_once ABSPATH . 'wp-admin/includes/file.php';
        require_once ABSPATH . 'wp-admin/includes/image.php';

        $results = [];
        foreach ($jobs as $job) {
            $article_id = $job['articleId'];
            $action     = $job['action'] ?? 'publish';
            $wp_post_id = !empty($job['wpPostId']) ? (int) $job['wpPostId'] : 0;

            if ($action === 'delete') {
                if ($wp_post_id > 0) {
                    wp_delete_post($wp_post_id, !empty($job['forceDelete']));
                }
                $results[] = ['articleId' => $article_id, 'success' => true];
                continue;
            }

            // Sideload featured image locally if URL provided
            $featured_id = 0;
            if (!empty($job['featuredMediaUrl']) && strpos($job['featuredMediaUrl'], get_site_url()) === false) {
                $tmp_id = media_sideload_image($job['featuredMediaUrl'], 0, $job['title'] ?? '', 'id');
                if (!is_wp_error($tmp_id)) {
                    $featured_id = (int) $tmp_id;
                    $new_src = wp_get_attachment_url($featured_id);
                    if ($new_src && !empty($job['contentHtml'])) {
                        $job['contentHtml'] = str_replace($job['featuredMediaUrl'], $new_src, $job['contentHtml']);
                    }
                }
            }

            $post_args = [
                'post_type'    => $job['postType'] ?: 'post',
                'post_title'   => $job['title'] ?: 'Untitled',
                'post_name'    => $job['slug'] ?: '',
                'post_content' => $job['contentHtml'] ?: '',
                'post_excerpt' => $job['excerpt'] ?: '',
                'post_status'  => in_array($action, ['publish', 'draft', 'pending'], true) ? $action : 'draft',
            ];
            if ($wp_post_id > 0) {
                $post_args['ID'] = $wp_post_id;
                $saved_id = wp_update_post($post_args, true);
            } else {
                $saved_id = wp_insert_post($post_args, true);
            }

            if (is_wp_error($saved_id)) {
                $results[] = ['articleId' => $article_id, 'success' => false, 'error' => $saved_id->get_error_message()];
                continue;
            }

            if ($featured_id > 0) {
                set_post_thumbnail($saved_id, $featured_id);
            }

            if (!empty($job['customFields']) && is_array($job['customFields']) && function_exists('update_field')) {
                foreach ($job['customFields'] as $fk => $fv) {
                    update_field($fk, $fv, $saved_id);
                }
            }

            if (!empty($job['taxonomies']) && is_array($job['taxonomies'])) {
                self::apply_post_taxonomies($saved_id, $job['taxonomies']);
            }

            $results[] = [
                'articleId' => $article_id,
                'success'   => true,
                'wpPostId'  => (int) $saved_id,
                'wpUrl'     => get_permalink($saved_id),
                'wpStatus'  => get_post_status($saved_id),
            ];
        }

        wp_remote_post($ack_url, [
            'headers' => ['Content-Type' => 'application/json'],
            'body'    => wp_json_encode([
                'websiteId'  => $status['websiteId'],
                'siteSecret' => $status['siteSecret'],
                'results'    => $results,
            ]),
            'timeout' => 30,
        ]);

        $status['lastSyncAt'] = gmdate('Y-m-d H:i:s') . ' UTC';
        update_option(self::OPTION_KEY, $status);
        return count($results);
    }

    private static function apply_post_taxonomies($post_id, $taxonomies) {
        $map = [
            'categorySlugs' => 'category',
            'categories'    => 'category',
            'tagSlugs'      => 'post_tag',
            'tags'          => 'post_tag',
        ];

        foreach ($taxonomies as $key => $raw_values) {
            if (!is_array($raw_values) || empty($raw_values)) {
                continue;
            }
            $taxonomy = $map[$key] ?? $key;
            if (!taxonomy_exists($taxonomy)) {
                continue;
            }

            $term_ids = [];
            foreach ($raw_values as $val) {
                if (is_numeric($val)) {
                    $term_ids[] = (int) $val;
                    continue;
                }
                $slug_or_name = trim((string) $val);
                if ($slug_or_name === '') {
                    continue;
                }
                $term = get_term_by('slug', $slug_or_name, $taxonomy);
                if (!$term) {
                    $term = get_term_by('name', $slug_or_name, $taxonomy);
                }
                if ($term && !is_wp_error($term)) {
                    $term_ids[] = (int) $term->term_id;
                } else {
                    $created = wp_insert_term($slug_or_name, $taxonomy, [
                        'slug' => sanitize_title($slug_or_name),
                    ]);
                    if (!is_wp_error($created) && !empty($created['term_id'])) {
                        $term_ids[] = (int) $created['term_id'];
                    }
                }
            }

            if (!empty($term_ids)) {
                wp_set_object_terms($post_id, $term_ids, $taxonomy, false);
            }
        }
    }

    private static function redirect_with_message($msg, $type = 'info') {
        $url = add_query_arg(
            [
                'page'     => self::MENU_SLUG,
                'wpa_msg'  => $msg,
                'wpa_type' => $type,
            ],
            admin_url('options-general.php')
        );
        wp_safe_redirect($url);
        exit;
    }
}

WP_Automation_Connector::init();
