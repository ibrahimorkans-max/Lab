import type { Metadata, Viewport } from 'next';
import { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'Home visits',
  description: 'Home collection run sheet for phlebotomists, works offline',
  manifest: '/manifest.webmanifest',
  icons: { icon: '/field-icon.svg' },
  appleWebApp: { capable: true, title: 'Home visits', statusBarStyle: 'default' },
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#1f4e8c' };

export default function FieldLayout({ children }: { children: ReactNode }) {
  return children;
}
