import { NextRequest, NextResponse } from "next/server";
import { neon } from "@neondatabase/serverless";

// 環境変数 DATABASE_URL からNeonデータベースクライアントを取得
function getSql() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set");
  }return neon(url);
}

// テーブルが存在しない場合に自動作成するヘルパー関数
async function ensureTable(sql: ReturnType<typeof neon>) {
  await sql`
    CREATE TABLE IF NOT EXISTS reports (
      id SERIAL PRIMARY KEY,
      lat DOUBLE PRECISION NOT NULL,
      lon DOUBLE PRECISION NOT NULL,
      rain DOUBLE PRECISION NOT NULL,
      t BIGINT NOT NULL,
      comment TEXT DEFAULT '',
      photo TEXT
    )
  `;
}

// GET: すべての水ハネ報告を取得
export async function GET() {
  try {
    const sql = getSql();
    await ensureTable(sql);

    const rows = await sql`
      SELECT id, lat, lon, rain, t, comment, photo
      FROM reports
      ORDER BY t DESC
    `;

    // フロントエンドで扱いやすい形式に変換
    const formatted = rows.map((row) => ({
      id: String(row.id),
      lat: Number(row.lat),
      lon: Number(row.lon),
      rain: Number(row.rain),
      t: Number(row.t),
      comment: row.comment || "",
      photo: row.photo || null,
    }));

    return NextResponse.json({ reports: formatted });
  } catch (error) {
    console.error("GET /api/reports error:", error);
    return NextResponse.json(
      { error: "データベースからの取得に失敗しました" },
      { status: 500 }
    );
  }
}

// POST: 新しい水ハネ報告を保存
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { lat, lon, rain, t, comment, photo } = body;

    if (typeof lat !== "number" || typeof lon !== "number") {
      return NextResponse.json({ error: "位置情報が不正です" }, { status: 400 });
    }

    const sql = getSql();
    await ensureTable(sql);

    const inserted = await sql`
      INSERT INTO reports (lat, lon, rain, t, comment, photo)
      VALUES (${lat}, ${lon}, ${Number(rain) || 0}, ${Number(t) || Date.now()}, ${comment || ""}, ${photo || null})
      RETURNING id, lat, lon, rain, t, comment, photo
    `;

    const row = inserted[0];
    return NextResponse.json({
      report: {
        id: String(row.id),
        lat: Number(row.lat),
        lon: Number(row.lon),
        rain: Number(row.rain),
        t: Number(row.t),
        comment: row.comment || "",
        photo: row.photo || null,
      },
    });
  } catch (error) {
    console.error("POST /api/reports error:", error);
    return NextResponse.json(
      { error: "報告の保存に失敗しました" },
      { status: 500 }
    );
  }
}

// DELETE: 報告の削除（個別削除または全消去）
export async function DELETE(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const all = searchParams.get("all");

    const sql = getSql();
    await ensureTable(sql);

    if (all === "true") {
      await sql`DELETE FROM reports`;
      return NextResponse.json({ success: true });
    }

    if (id) {
      await sql`DELETE FROM reports WHERE id = ${Number(id)}`;
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "削除対象が指定されていません" }, { status: 400 });
  } catch (error) {
    console.error("DELETE /api/reports error:", error);
    return NextResponse.json(
      { error: "削除に失敗しました" },
      { status: 500 }
    );
  }
}
