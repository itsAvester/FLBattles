import "./globals.css";
import "./components/v22-community-banner.css";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import NavBar from "./components/NavBar";
import SiteFooter from "./components/SiteFooter";
import { Sora } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import RegisteredProducerCount from "./components/RegisteredProducerCount";
import { LatestWinner } from "./components/RecentChampions";

const sora = Sora({
  subsets: ["latin"],
  display: "swap",
  // Keep the legacy CSS variable so existing page and Ember styles use Sora.
  variable: "--font-manrope",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#050505",
};

export const metadata: Metadata = {
  metadataBase: new URL("https://flbattles.com"),
  applicationName: "FLBattles",
  title: {
    default: "FLBattles | Beat Battles with Friends",
    template: "%s | FLBattles",
  },
  description:
    "Host private beat battles with friends, flip samples, vote on beats, or compete in ranked seasons.",
  keywords: [
    "beat battles",
    "beat battle",
    "online beat battles",
    "producer beat battles",
    "music producer battles",
    "ranked beat battles",
    "custom beat battles",
    "sample-based beat battles",
    "FL Studio beat battles",
    "FLBattles",
  ],
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: "FLBattles | Beat Battles with Friends",
    description:
      "Host private beat battles with friends or compete in ranked seasons and climb the leaderboard.",
    url: "https://flbattles.com",
    siteName: "FLBattles",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "FLBattles | Beat Battles with Friends",
    description:
      "Host private beat battles with friends or compete in ranked seasons and climb the leaderboard.",
  },
  robots: {
    index: true,
    follow: true,
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={sora.variable}>
      <body>
        <div className="fl-site-first-screen">
          <NavBar />

          <div className="fl-community-banner" aria-label="Community activity">
            <div className="fl-community-count">
              <span className="fl-community-dot" aria-hidden="true" />
              <RegisteredProducerCount className="fl-community-number" suffix="+" />
              <span>Producers joined</span>
            </div>
            <LatestWinner />
          </div>

          <main className="page">{children}</main>
        </div>

        <SiteFooter />
        <Analytics />
      </body>
    </html>
  );
}
