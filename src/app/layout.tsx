import type { Metadata } from "next";
import AppToastHost from "@/components/AppToastHost";
import "./globals.css";

export const metadata: Metadata = {
  title: "PitchTrade | 실시간 축구 선수 트레이딩",
  description:
    "축구 경기 라인업과 실시간 선수 시세를 보며 가상 포인트로 선수를 사고파는 축구 선수 트레이딩 서비스",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko">
      <body className="min-h-screen bg-[#F6F8F7] text-[#0F172A] antialiased selection:bg-[#00985F] selection:text-white">
        {children}
        <AppToastHost />
      </body>
    </html>
  );
}
