import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Atkinson_Hyperlegible_Mono, Host_Grotesk } from 'next/font/google';
import { Toaster } from '@/components/ui/sonner';
import './globals.css';

// Console identity (ADR-0212): Host Grotesk for what people read, Atkinson Hyperlegible Mono for
// what the system wrote. Both SIL Open Font License 1.1.
const host = Host_Grotesk({
  subsets: ['latin'],
  weight: ['400', '500'],
  variable: '--font-host',
  display: 'swap',
});
const mono = Atkinson_Hyperlegible_Mono({
  subsets: ['latin'],
  weight: ['400', '500'],
  variable: '--font-atkinson-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: 'AI Company OS', template: '%s · AI Company OS' },
  description: 'Company and project workspace',
};

// <meta name="color-scheme">: the browser paints the canvas in the right scheme before CSS loads.
export const viewport: Viewport = { colorScheme: 'light dark' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${host.variable} ${mono.variable}`}>
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        {children}
        <Toaster position="bottom-right" closeButton />
      </body>
    </html>
  );
}
