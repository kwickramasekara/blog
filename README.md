# Blog

A minimal blog made with [eleventy](https://www.11ty.dev/) - content managed with [Decap CMS](https://decapcms.org/) and hosted at [Netlify](https://www.netlify.com/).

## Local Development

- `dev` - Starts serving the site locally at 8080.
- `dev:cms` - Starts a Decap CMS server locally.
  1. Run both `dev` and `dev:cms` in parallel.
  2. Point the browser to `http://localhost:8080/admin`.

**Note:**
Git hooks are enabled with [Husky](https://typicode.github.io/husky) to run Prettier formatting on commits.

Cloudinary credentials used by the one-off migration script live in `.env` (or `.env.local`). Both files are git ignored; see `.env.example` for the expected variables. Never commit the Cloudinary API secret.

## Folder Structure

- `.husky` - Git hooks.
- `admin` - Decap CMS for authoring blog posts.
- `dist` - Git ignored; build dumps all static files here.
- `migration-map.json` - Audit trail for the Uploadcare-to-Cloudinary image migration.
- `scripts` - One-off maintenance scripts.
- `src` - All source files read by eleventy.
  - `posts` directory can be extracted out for site migrations.
    - `posts.11tydata.json` is only added to set global settings for blog posts.

## Blog posts

With the idea of keeping the markdown syntax of blog posts highly compatible and to make it easy to do lift-and-shifts of content, some authoring choices have been made for certain scenarios.

### Images

Include captions for all images as a general rule of thumb. Some images may be used as props and those can be left alone.

**Markdown:**
`![](image-url "image-caption")`

**Compiled HTML:**
`<figure><img src="img-url" alt="image-caption"><figcaption>image-caption</figcaption></figure>`

**Style:**
The caption is rendered underneath the image with the same style as the hero image caption. During the HTML build, any standalone body image with a Markdown title is wrapped in a `<figure>` and the title becomes its `<figcaption>` and `<img alt>`.

**Note:** In the Decap image block, use **Title** for the image caption. It is rendered underneath the image at build time and in the rich-text editor preview, and is also used as the image alt text. If there is no title, the alt text is left empty.

**Note:** Content image elements get enhanced with lazy loading, `width`/`height`, and an inline blurred placeholder during the HTML build. Hero images get the same treatment but load eagerly with `fetchpriority="high"`. See `.eleventy.js` and `images.js` for more details.

#### Image hosting

Images are hosted on [Cloudinary](https://cloudinary.com/) and uploaded through a small, upload-only widget in Decap CMS. Choosing an image with the **Choose an image** button in the cover image field or the Markdown image block opens a drag-and-drop dialog and uploads directly with Cloudinary's unsigned upload API. There is no Cloudinary login, popup, or third-party cookie dependency.

- Browsing, selecting, or deleting existing Cloudinary assets from the CMS is not supported. The widget only uploads a new image and inserts its URL.
- The cloud name, unsigned preset (`blog_unsigned`), and folder (`blog`) are public and live in `admin/config.yml`. No API key or secret is sent to the browser. The API secret stays in `.env`/`.env.local` and is only used by the one-off migration script.
- Unsigned presets are public by design. Keep the preset restrictions in place: `allowed_formats` limited to the formats above, `asset_folder: blog`, `overwrite: false`, and `disallow_public_id: true`. Cloudinary's plan limits are the server-side backstop for file size.
- The uploader accepts JPG, PNG, WebP, AVIF, HEIC, and HEIF. The `blog_unsigned` preset also restricts uploads to those formats. Keep the preset's `allowed_formats` and `admin/cloudinary-upload.js` in sync if you change them.
- Raster images with a longest edge over 2048 px are downscaled once in the browser to 2048 px, preserving aspect ratio and EXIF orientation. Images at or below 2048 px are uploaded unchanged; they are not re-encoded just to reduce file size. Animated images are uploaded unchanged to preserve their animation.
- Cloudinary upload presets do not support a per-preset byte-size limit, so the uploader checks the final file size against Cloudinary's 10 MB limit before uploading. Files that are still over 10 MB, including files at or below 2048 px, show a clear error and are not uploaded. There is no multi-pass compression loop.
- HEIC/HEIF files can be uploaded unchanged when they are within the size limit. If an oversized HEIC/HEIF cannot be decoded by the browser, the uploader shows an error instead of uploading it. Safari can decode HEIC; most other browsers cannot.
- Content stores canonical, transformation-free Cloudinary URLs. The build applies the display transformation (`c_limit,w_1280,h_1280/f_auto/q_auto`) to body and hero images, the share-card transformation (`c_fill,g_auto,w_1200,h_630/f_auto/q_auto`) to social images, and the author image transformation (`c_limit,w_240,h_240/f_auto/q_auto`).
- A post's `shareCardImage` object supplies the hero and social image (`image`) and optional title (`title`). The title doubles as the image alt text (falling back to the post title when empty) and is shown as the hero caption. Posts without a cover image use `site.defaultShareCardImage` for social meta.
- Metadata and 24 px blurred JPEG LQIPs are fetched at build time with `fl_getinfo` and Cloudinary transformations, then cached indefinitely by `@11ty/eleventy-fetch` in `node_modules/.cache/images`.
- The Cloudinary Free plan allows 10 MB or 25 MP per image and 25 monthly credits. Images that exceed those limits must be downscaled before upload.
- The standalone **Media** item is hidden from the CMS navigation; the uploader is only available from image fields.

#### Migrating legacy Uploadcare images

The existing Uploadcare images were migrated with `npm run migrate:images`. The script audits every Uploadcare URL referenced in `src/`, resizes originals that exceed Cloudinary's size/MP limits at JPEG quality 90, uploads them to `blog/<uploadcare-uuid>`, writes `migration-map.json`, rewrites `src/`, and verifies the Cloudinary assets. It is idempotent, skips assets already recorded in the map, and never deletes anything from Uploadcare. Use `npm run migrate:images -- --dry-run` to audit without uploading or rewriting.

Four originals needed downscaling before upload. Uploadcare support remains in `images.js` as a fallback until the migration is fully verified; it can be removed after that.

#### Image attributions

Proper attribution for image sources is required. Include the source as plain text in the caption. Do not add links to image captions.

**Example:**
`![](image-url "Figure 1. Source: PAI")`

**Example post:**
[What they don't teach you in school](https://blog.keithw.me/what-they-dont-teach-you-in-school/#credit-score)

### YouTube videos

Use the video thumbnail as the image and the video title as the caption. Captions are text-only, so put the link to the video in the body text near the image.

**Markdown:**
`![](youtube-thumbnail-url "image-caption")`

**Body link:**
`The [video above](youtube-url) will go over...`

**Compiled HTML:**
`<figure><img src="img-url" alt="image-caption"><figcaption>image-caption</figcaption></figure>`

**Style:**
Same as image captions above, using the video thumbnail as the image and the video title as the caption.

**Note:**
To get the high-res thumbnail of a YouTube video, visit `http://img.youtube.com/vi/<video-id>/maxresdefault.jpg`. Remember to replace `video-id` with the id of the video.

**Example:**
[Free materials for part 107 exam](https://blog.keithw.me/part-107-exam/)
