import type { MetadataRoute } from 'next';
import { buildSitemapBlogEntries } from '@profullstack/autoblog/feeds';
import { listPosts, SITE_URL } from '@/lib/blog';
import { listPublicFundraisers } from '@/lib/fundraisers/page-data';

export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [posts, fundraisers] = await Promise.all([listPosts(500), listPublicFundraisers({ limit: 500 }).catch(() => [])]);

  const staticRoutes: MetadataRoute.Sitemap = [
    '',
    '/login',
    '/register',
    '/finance',
    '/near',
    '/pricing',
    '/wallet',
    '/dashboard',
    '/terms',
    '/privacy',
    '/custody',
    '/docs',
    '/explorer',
    '/about',
    '/contact',
    '/escrow',
    '/fund',
    '/reputation',
    '/help',
    '/security',
    '/blog',
    '/features',
    '/solutions/digital-banking',
    '/businesses',
    '/clients',
  ].map((path) => ({
    url: `${SITE_URL}${path}`,
    changeFrequency: path === '/blog' ? 'daily' : 'weekly',
    priority: path === '' ? 1 : 0.7,
  }));

  const blogRoutes = buildSitemapBlogEntries({
    posts: posts.map((p) => ({
      slug: p.slug,
      title: p.title,
      publishedAt: p.published_at,
    })),
    baseUrl: SITE_URL,
    changeFrequency: 'weekly',
  });

  const fundRoutes: MetadataRoute.Sitemap = fundraisers.map((f) => ({
    url: `${SITE_URL}/fund/${f.slug}`,
    lastModified: f.updated_at,
    changeFrequency: 'daily',
    priority: 0.6,
  }));

  return [...staticRoutes, ...blogRoutes, ...fundRoutes];
}
