'use client';

import { useState } from 'react';

export default function ShareButtons({ url, title }: { url: string; title: string }) {
  const [copied, setCopied] = useState(false);
  const text = encodeURIComponent(`Please support: ${title}`);
  const u = encodeURIComponent(url);
  const links = [
    { label: 'X', href: `https://x.com/intent/post?text=${text}&url=${u}` },
    { label: 'Bluesky', href: `https://bsky.app/intent/compose?text=${text}%20${u}` },
    { label: 'Facebook', href: `https://www.facebook.com/sharer/sharer.php?u=${u}` },
    { label: 'Email', href: `mailto:?subject=${encodeURIComponent(title)}&body=${text}%0A%0A${u}` },
  ];

  async function copy() {
    try {
      if (navigator.share) {
        await navigator.share({ title, url });
        return;
      }
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* dismissed */
    }
  }

  return (
    <div>
      <button
        type="button"
        onClick={copy}
        className="w-full py-2.5 rounded-xl border border-gray-600 text-gray-100 hover:border-purple-500 font-medium"
      >
        {copied ? 'Link copied' : 'Share'}
      </button>
      <div className="mt-2 flex justify-center gap-4 text-sm">
        {links.map((l) => (
          <a key={l.label} href={l.href} target="_blank" rel="noopener noreferrer" className="text-gray-400 hover:text-purple-300">
            {l.label}
          </a>
        ))}
      </div>
    </div>
  );
}
