import type { NextConfig } from "next";

// 프로덕션 CSP는 report-only 로 먼저 배포해 Firebase/Google/Apple SDK 위반을
// 모니터링한 뒤 점진적으로 enforcing 으로 전환한다.
const cspReportOnly =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' " +
    "https://*.gstatic.com https://*.googleapis.com https://apis.google.com " +
    "https://*.firebaseapp.com https://*.firebase.com " +
    // Google AdSense
    "https://pagead2.googlesyndication.com https://*.googlesyndication.com " +
    "https://*.googleadservices.com https://*.doubleclick.net https://tpc.googlesyndication.com " +
    "https://adservice.google.com https://adservice.google.co.kr " +
    // 토스페이먼츠 결제위젯
    "https://js.tosspayments.com https://*.tosspayments.com; " +
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "img-src 'self' data: blob: https:; " +
  "font-src 'self' data: https://fonts.gstatic.com; " +
  "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com " +
    "wss://*.firebaseio.com https://*.firebase.com https://*.firebaseapp.com " +
    "https://securetoken.googleapis.com https://identitytoolkit.googleapis.com " +
    "https://*.neon.tech https://firebasestorage.googleapis.com " +
    // Google AdSense
    "https://pagead2.googlesyndication.com https://*.googlesyndication.com " +
    "https://*.doubleclick.net https://*.google.com " +
    // 토스페이먼츠 결제 API·이벤트 수집
    "https://api.tosspayments.com https://*.tosspayments.com; " +
  "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com https://appleid.apple.com " +
    // Google AdSense iframe
    "https://googleads.g.doubleclick.net https://tpc.googlesyndication.com " +
    "https://*.googlesyndication.com " +
    // 결제위젯 iframe — 카드사 인증창이 토스 도메인 안에서 열린다
    "https://*.tosspayments.com; " +
  "object-src 'none'; " +
  "base-uri 'self'; " +
  "form-action 'self'; " +
  "frame-ancestors 'none'; " +
  "upgrade-insecure-requests";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-XSS-Protection", value: "1; mode=block" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    // 터치출석 얼굴인식은 same-origin 카메라 사용 → camera=(self) 허용. mic/geo 는 계속 차단.
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(), geolocation=(), interest-cohort=()",
  },
  // Report-Only: 실제 차단하지 않고 위반만 브라우저 콘솔에 리포트. 안정화 후 enforcing 전환.
  { key: "Content-Security-Policy-Report-Only", value: cspReportOnly },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
];

/**
 * 제목·설명·canonical 을 <head> 안에 넣어 보낼 로봇 목록.
 * Next.js 는 '자바스크립트를 실행하는 로봇'인 Googlebot 에게 메타데이터를 body 쪽으로 늦게 흘려보낸다.
 * 그러면 원본 HTML 의 canonical 이 body 에 있어 구글이 무시할 수 있다
 * (Search Console '사용자가 선택한 표준이 없는 중복 페이지' — 2026-12-05 애드센스 거절 점검).
 * 그래서 Next 기본 목록(node_modules/next/dist/shared/lib/router/utils/html-bots.js)에 Googlebot 을 더한다.
 * 🚨 이 값은 기본 목록을 '대체'하므로 기본 목록을 빼면 빙·네이버·애드센스 로봇이 거꾸로 body 로 받는다.
 * 일반 사용자 화면에는 영향 없음.
 */
const HTML_LIMITED_BOTS =
  /Googlebot|[\w-]+-Google|Google-[\w-]+|Chrome-Lighthouse|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti|googleweblight/i;

const nextConfig: NextConfig = {
  htmlLimitedBots: HTML_LIMITED_BOTS,
  images: {
    // Next.js <Image> 가 허용할 외부 이미지 호스트 화이트리스트.
    // Cloudinary 직접 URL은 대체로 optimizeCloudinaryUrl() 로 변환 후 그대로 쓰지만,
    // <Image> 로 감싸 사용할 경우를 대비해 등록.
    remotePatterns: [
      { protocol: "https", hostname: "res.cloudinary.com" },
      { protocol: "https", hostname: "firebasestorage.googleapis.com" },
      { protocol: "https", hostname: "lh3.googleusercontent.com" }, // Google 프로필
      { protocol: "https", hostname: "appleid.cdn-apple.com" }, // Apple 프로필
    ],
  },
  async redirects() {
    return [
      // index.html 요청을 / 로 리다이렉트 (Bing 404 에러 방지)
      { source: "/index.html", destination: "/", permanent: true },
    ];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
      {
        // API 라우트 CORS: 같은 도메인만 허용
        source: "/api/:path*",
        headers: [
          ...securityHeaders,
          {
            key: "Access-Control-Allow-Origin",
            value: process.env.ALLOWED_ORIGIN || "https://moducm.com",
          },
          { key: "Access-Control-Allow-Methods", value: "GET, POST, PUT, DELETE, OPTIONS" },
          { key: "Access-Control-Allow-Headers", value: "Content-Type, Authorization" },
        ],
      },
    ];
  },
};

export default nextConfig;
