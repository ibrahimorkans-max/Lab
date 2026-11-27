/**
 * Exported as static files that the API serves (apps/api/src/bootstrap.ts), so a
 * Branch Node serves the UI on the LAN with no internet and no separate web server.
 * Routes use query strings (/orders/view?id=…) because a static export has no
 * server to resolve dynamic segments.
 */
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'export',
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
};
export default nextConfig;
