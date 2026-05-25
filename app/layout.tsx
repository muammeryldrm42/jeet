import './globals.css';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'JEET — How much did you leave on the table?',
  description: 'Paste any Solana wallet. See exactly how much money was jeeted by selling too early. 100% real on-chain data. No API keys, no signup, no wallet connection.',
  openGraph: {
    title: 'JEET — Diamond hands? More like paper hands.',
    description: 'Calculate your jeet damage. Real on-chain data.',
    type: 'website'
  },
  twitter: {
    card: 'summary_large_image',
    title: 'JEET — How much did you leave on the table?',
    description: 'Calculate your jeet damage. Real on-chain data.'
  }
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="scanline" />
        {children}
      </body>
    </html>
  );
}
