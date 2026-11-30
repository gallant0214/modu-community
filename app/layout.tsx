import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { AuthProvider } from "@/app/components/auth-provider";
import RequireNicknameModal from "@/app/components/require-nickname-modal";
import RequireTermsModal from "@/app/components/require-terms-modal";
import { NavBar } from "@/app/components/nav-bar";
import { AppResilience } from "@/app/components/app-resilience";
import { WebPushInitializer } from "@/app/components/web-push-initializer";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { VisitTracker } from "@/app/components/visit-tracker";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// 🚨 여기에 alternates.canonical 을 넣지 말 것 — canonical 을 지정하지 않은 모든 하위 페이지가
//    상속받아 전부 홈("/")을 가리키게 된다. 페이지별 canonical 은 app/lib/seo.ts pageMeta() 로.
export const metadata: Metadata = {
  title: {
    default: "모두의 지도사 — 체육지도사 종목 후기·실기구술·스포츠 구인·거래",
    template: "%s | 모두의 지도사",
  },
  description: "종목별 경험과 정보를 나누는 종목 후기. 실기·구술 후기, 스포츠 구인 공고를 한곳에서 확인하세요.",
  metadataBase: new URL("https://moducm.com"),
  openGraph: {
    title: "모두의 지도사",
    description: "회원관리부터 센터운영·중고거래·소통까지 — 스포츠 센터 운영에 필요한 모든 것",
    url: "https://moducm.com",
    siteName: "모두의 지도사",
    images: [{ url: "/og-image.png", width: 1200, height: 630, alt: "모두의 지도사" }],
    locale: "ko_KR",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "모두의 지도사",
    description: "회원관리부터 센터운영·중고거래·소통까지 — 스포츠 센터 운영에 필요한 모든 것",
    images: ["/og-image.png"],
  },
  icons: {
    icon: [
      { url: "/favicon.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-48.png", sizes: "48x48", type: "image/png" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
  other: {
    "color-scheme": "light",
    "msvalidate.01": "0BB0F3FA8383FA4BC8A43B4559FFA2AF",
    // Google AdSense — 사이트 소유 확인용. 광고 스크립트는 홈 화면(HomeSideAds)에서만 불러온다(전역 삽입 금지)
    "google-adsense-account": "ca-pub-8524743081350160",
  },
  // Google Search Console 도메인 소유권 확인
  verification: {
    google: "-fpqD0AlGWoW59CpUniYl1w8epGJNB7729iZt7NRL9M",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko" suppressHydrationWarning className="light" style={{ colorScheme: "light" }}>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
        <link rel="manifest" href="/manifest.json" />
        {/* AdSense 스크립트는 여기 넣지 않는다 — CRM·결제 화면까지 광고가 붙는다. 홈 화면 HomeSideAds 참고 */}
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
        style={{
          // NavBar(56px) + safe-area-top
          paddingTop: 'calc(env(safe-area-inset-top, 0px) + 56px)',
          paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 20px)',
        }}
      >
        <AuthProvider>
          <AppResilience />
          <WebPushInitializer />
          <NavBar />
          {children}
          <RequireTermsModal />
          <RequireNicknameModal />
        </AuthProvider>
        <SpeedInsights />
        <VisitTracker />
      </body>
    </html>
  );
}
