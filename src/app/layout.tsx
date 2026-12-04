import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "水ハネ回避マップ",
  description: "雨の日の水ハネ危険箇所を共有し、安全な回避ルートを検索できるマップアプリ",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ja">
      <head>
        {/* Leaflet用のスタイルシートを読み込み */}
        <link
          rel="stylesheet"
          href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css"
        />
      </head>
      <body style={{ margin: 0, padding: 0, overflow: "hidden" }}>
        {children}
      </body>
    </html>
  );
}
