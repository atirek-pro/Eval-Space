/** @type {import('next').NextConfig} */
const nextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  reactCompiler: true,
  // Dashboard entry points open the first feature. Done here, before any page renders, rather than with
  // redirect() inside a page: a page that only redirects can't be rendered for Next's instant-navigation check.
  async redirects() {
    return [
      { source: "/dashboard", destination: "/dashboard/compare-models/manual", permanent: false },
      { source: "/dashboard/compare-models", destination: "/dashboard/compare-models/manual", permanent: false },
    ];
  },
};

export default nextConfig;
