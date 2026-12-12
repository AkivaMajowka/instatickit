# Website

InstaticKit's one-page website: plain HTML and CSS, no build step, no third-party requests.
The only script copies the install command.

- `index.html`, `styles.css`, `site.js`.
- `favicon.svg`: the logo. `favicon.ico` and `apple-touch-icon.png` are rendered from it.
- `sitemap.xml` and `robots.txt` for search engines. Update `lastmod` in the sitemap when the page changes.
- `images` links to `../docs/images`, so the README and the site share the same screenshots.
- `fonts`: Inter (SIL Open Font License, `fonts/LICENSE-Inter.txt`), the dashboard's font.

The colours match the dashboard's (`apps/web/src/styles.css`). The rename script covers this
folder like the rest of the repository.

## Preview

Serve the folder with any static server, for example:

```sh
cd website && python3 -m http.server 8000
```

## Publish

The **Website** workflow (`.github/workflows/pages.yml`) publishes it to GitHub Pages. It only
runs when started by hand. Before the first run: turn on Pages with "GitHub Actions" as the
source, and set the custom domain in the repository's Pages settings.

What it says must stay true: features as tested or beta exactly as in the README's table, no
numbers, quotes or integrations that don't exist, and screenshots from demo data only.
