# Web performance budget

The public landing page is held to these release targets on a representative mid-tier mobile device over simulated slow 4G:

- Largest Contentful Paint at or below 2.5 seconds at the 75th percentile.
- Initial JavaScript, including module preloads, at or below 75 KB gzipped. The 3D demo loads after the hero image settles and the demo approaches the viewport.
- The responsive mobile hero image at or below 25 KB; all six below-fold feature images at or below 75 KB combined.
- Below-fold feature images do not start downloading before they approach the viewport.
- The decorative WebGL preview uses at most a 1.5 device-pixel ratio and schedules no animation frames while offscreen, while the document is hidden, or when reduced motion is requested.

`npm run build && npm run check:landing-budget` enforces the asset and entry bundle limits in CI. The landing page Playwright tests check request ordering, including a slow or missing hero image. Before a release, run a mobile Lighthouse trace against the preview deployment and record its LCP in the release notes. Use browser performance tooling to verify zero continuing frames after scrolling the WebGL preview offscreen and after hiding the tab.
