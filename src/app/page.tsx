"use client";

import React, { useEffect, useRef, useState } from "react";
import type * as LeafletType from "leaflet";

interface ReportItem {
  id?: string | number;
  lat: number;
  lon: number;
  rain: number;
  t: number;
  comment?: string;
  photo?: string;
  e?: string | null;
}

interface LatLon {
  lat: number;
  lon: number;
}

interface RoadEdge {
  k: string;
  a: string;
  b: string;
  len: number;
  r: number;
  mid: LatLon;
}

interface GraphData {
  nodes: Map<string, LatLon>;
  edges: RoadEdge[];
  adj: Map<string, { to: string; e: RoadEdge }[]>;
}

const HALF = 24;
const SNAP_M = 40;
const RAD = 25;
const Z = 16;
const RD = "https://cyberjapandata.gsi.go.jp/xyz/experimental_rdcl/";
const VT = "https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/";
const J_AMEDAS = "https://www.jma.go.jp/bosai/amedas/";

function getLocalDatetimeString(date: Date): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function dist(p: LatLon, q: LatLon): number {
  const dx = (q.lon - p.lon) * 111320 * Math.cos((p.lat * Math.PI) / 180);
  const dy = (q.lat - p.lat) * 110540;
  return Math.hypot(dx, dy);
}

function decodeTile(buf: Uint8Array) {
  let p = 0;
  const layers: Record<string, { name: string; features: { type: number; geom: number[] }[]; extent: number }> = {};
  const vi = () => {
    let r = 0, m = 1, b = 0;
    do {
      b = buf[p++];
      r += (b & 127) * m;
      m *= 128;
    } while (b & 128);
    return r;
  };
  const skip = (w: number) => {
    if (w === 0) vi();
    else if (w === 1) p += 8;
    else if (w === 2) p += vi();
    else if (w === 5) p += 4;
  };
  const msg = (end: number, fn: (f: number, w: number) => void) => {
    while (p < end) {
      const t = vi();
      fn(t >> 3, t & 7);
    }
  };
  msg(buf.length, (f, w) => {
    if (f === 3 && w === 2) {
      const len = vi();
      const end = p + len;
      const L = { name: "", features: [] as { type: number; geom: number[] }[], extent: 4096 };
      msg(end, (f2, w2) => {
        if (f2 === 1 && w2 === 2) {
          const l = vi();
          L.name = new TextDecoder().decode(buf.subarray(p, p + l));
          p += l;
        } else if (f2 === 2 && w2 === 2) {
          const l = vi();
          const e = p + l;
          const F = { type: 0, geom: [] as number[] };
          msg(e, (f3, w3) => {
            if (f3 === 3 && w3 === 0) F.type = vi();
            else if (f3 === 4 && w3 === 2) {
              const l2 = vi();
              const e2 = p + l2;
              while (p < e2) F.geom.push(vi());
            } else skip(w3);
          });
          L.features.push(F);
        } else if (f2 === 5 && w2 === 0) L.extent = vi();
        else skip(w2);
      });
      layers[L.name] = L;
    } else skip(w);
  });
  return layers;
}

function featLines(F: { type: number; geom: number[] }): [number, number][][] {
  const out: [number, number][][] = [];
  const g = F.geom;
  let x = 0, y = 0, cur: [number, number][] | null = null, i = 0;
  while (i < g.length) {
    const ci = g[i++];
    const cmd = ci & 7;
    const cnt = ci >> 3;
    for (let k = 0; k < cnt && cmd !== 7; k++) {
      const dx = g[i++];
      const dy = g[i++];
      x += (dx >>> 1) ^ -(dx & 1);
      y += (dy >>> 1) ^ -(dy & 1);
      if (cmd === 1) {
        cur = [];
        out.push(cur);
      }
      if (cur) cur.push([x, y]);
    }
  }
  return out;
}

const tx2lon = (x: number) => (x / Math.pow(2, Z)) * 360 - 180;
const ty2lat = (y: number) => (180 / Math.PI) * Math.atan(Math.sinh(Math.PI - (2 * Math.PI * y) / Math.pow(2, Z)));
const lon2tx = (l: number) => Math.floor(((l + 180) / 360) * Math.pow(2, Z));
const lat2ty = (a: number) =>
  Math.floor(((1 - Math.log(Math.tan((a * Math.PI) / 180) + 1 / Math.cos((a * Math.PI) / 180)) / Math.PI) / 2) * Math.pow(2, Z));

function popHeap(h: [number, string][]): [number, string] {
  const t = h[0];
  const l = h.pop()!;
  if (h.length) {
    h[0] = l;
    let i = 0;
    while (true) {
      const a = 2 * i + 1;
      const b = a + 1;
      let m = i;
      if (a < h.length && h[a][0] < h[m][0]) m = a;
      if (b < h.length && h[b][0] < h[m][0]) m = b;
      if (m === i) break;
      [h[m], h[i]] = [h[i], h[m]];
      i = m;
    }
  }
  return t;
}

function pushHeap(h: [number, string][], x: [number, string]) {
  h.push(x);
  let i = h.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (h[p][0] <= h[i][0]) break;
    [h[p], h[i]] = [h[i], h[p]];
    i = p;
  }
}

export default function HomePage() {
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [mode, setMode] = useState<"start" | "goal" | "report">("goal");
  const [rain, setRain] = useState<number>(0);
  const [wind, setWind] = useState<{ speed: number; dir: number; dirName: string }>({ speed: 0, dir: 0, dirName: "-" });
  const [radarActive, setRadarActive] = useState(false);
  const [status, setStatus] = useState("場所を検索するか、タブを切り替えて地図をタップし、出発地・目的地を設定してください。");
  const [results, setResults] = useState<{ shortText: string; avoidText: string } | null>(null);

  // 報告モーダル用ステート
  const [modalOpen, setModalOpen] = useState(false);
  const [tempReportLoc, setTempReportLoc] = useState<LatLon | null>(null);
  const [reportTime, setReportTime] = useState("");
  const [reportRain, setReportRain] = useState<number>(0);
  const [reportComment, setReportComment] = useState("");
  const [reportPhotoPreview, setReportPhotoPreview] = useState<string>("");
  const [fetchingReportRain, setFetchingReportRain] = useState(false);
  const [submittingReport, setSubmittingReport] = useState(false);

  // Leaflet・内部データ用Ref
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const LRef = useRef<typeof LeafletType | null>(null);
  const mapRef = useRef<LeafletType.Map | null>(null);
  const roadLayerRef = useRef<LeafletType.LayerGroup | null>(null);
  const routeLayerRef = useRef<LeafletType.LayerGroup | null>(null);
  const repLayerRef = useRef<LeafletType.LayerGroup | null>(null);
  const pinLayerRef = useRef<LeafletType.LayerGroup | null>(null);
  const radarLayerRef = useRef<LeafletType.TileLayer | null>(null);

  const modeRef = useRef(mode);
  modeRef.current = mode;

  const sPRef = useRef<LatLon | null>(null);
  const gPRef = useRef<LatLon | null>(null);
  const reportsRef = useRef<ReportItem[]>([]);
  const graphRef = useRef<GraphData | null>(null);
  const amedasTableRef = useRef<Record<string, { lat: [number, number]; lon: [number, number]; kjName: string }> | null>(null);
　const rainRef = useRef(0);
  useEffect(() => {
    rainRef.current = rain;
    drawReports();
  }, [rain]);
  // 報告ピンの描画
  const drawReports = () => {
    const L = LRef.current;
    const repLayer = repLayerRef.current;
    if (!L || !repLayer) return;

    repLayer.clearLayers();
    for (const r of reportsRef.current) {
      if (r.rain > rainRef.current) continue;
      const timeStr = new Date(r.t).toLocaleTimeString("ja-JP", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      let tooltipHtml = `<b>報告: 雨量${r.rain}mm/h</b> (${timeStr})<br>`;
      if (r.comment) tooltipHtml += `<span style="color:#444;">「${r.comment}」</span><br>`;
      if (r.photo) {
        tooltipHtml += `<img src="${r.photo}" style="max-width:180px; max-height:180px; border-radius:6px; margin:6px 0; object-fit:cover; display:block;"><br>`;
      }
      tooltipHtml += `<span style="font-size:10px; color:#999;">クリックで削除</span>`;

      L.circleMarker([r.lat, r.lon], {
        radius: 7,
        color: "#fff",
        weight: 2,
        fillColor: "#1769d2",
        fillOpacity: 0.9,
      })
        .bindTooltip(tooltipHtml, { direction: "top" })
        .addTo(repLayer)
        .on("click", async () => {
          try {
            if (r.id !== undefined) {
              const res = await fetch(`/api/reports?id=${r.id}`, { method: "DELETE" });
              if (!res.ok) throw new Error();
            }
            reportsRef.current = reportsRef.current.filter((rep) => rep !== r);
            drawReports();
            setStatus("報告を削除しました。");
          } catch {
            setStatus("削除に失敗しました。");
          }
        });

      L.circle([r.lat, r.lon], {
        radius: RAD,
        color: "#1769d2",
        weight: 1,
        fillColor: "#1769d2",
        fillOpacity: 0.1,
        interactive: false,
      }).addTo(repLayer);
    }
  };

  // DBから報告一覧を取得
  const loadReportsFromApi = async () => {
    try {
      const res = await fetch("/api/reports");
      if (!res.ok) return;
      const data = await res.json();
      const list = Array.isArray(data) ? data : data.reports || data.data || [];
      reportsRef.current = list.map((item: Record<string, unknown>) => ({
        id: item.id as string | number | undefined,
        lat: Number(item.lat),
        lon: Number(item.lon),
        rain: Number(item.rain ?? 0),
        t: item.t ? Number(item.t) : item.created_at ? new Date(String(item.created_at)).getTime() : Date.now(),
        comment: item.comment ? String(item.comment) : "",
        photo: item.photo ? String(item.photo) : undefined,
      }));
      drawReports();
    } catch (e) {
      console.error("Failed to fetch reports:", e);
    }
  };

  const openReportModal = (lat: number, lon: number) => {
    setTempReportLoc({ lat, lon });
    setReportTime(getLocalDatetimeString(new Date()));
    setReportRain(rain || 0);
    setReportComment("");
    setReportPhotoPreview("");
    setModalOpen(true);
  };

  const updatePins = () => {
    const L = LRef.current;
    const pinLayer = pinLayerRef.current;
    if (!L || !pinLayer) return;
    pinLayer.clearLayers();
    if (sPRef.current) {
      L.marker([sPRef.current.lat, sPRef.current.lon]).bindTooltip("出発", { permanent: true, direction: "top" }).addTo(pinLayer);
    }
    if (gPRef.current) {
      L.marker([gPRef.current.lat, gPRef.current.lon]).bindTooltip("目的", { permanent: true, direction: "top" }).addTo(pinLayer);
    }
  };

  // マップ初期化
  useEffect(() => {
    let mounted = true;
    (async () => {
      if (!mapContainerRef.current || mapRef.current) return;
      const L = (await import("leaflet")).default;
      if (!mounted) return;
      LRef.current = L;

      L.Icon.Default.mergeOptions({
        iconRetinaUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon-2x.png",
        iconUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon.png",
        shadowUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-shadow.png",
      });

      const map = L.map(mapContainerRef.current, { zoomControl: false }).setView([36.541, 136.658], 15);
      L.control.zoom({ position: "topright" }).addTo(map);

      L.tileLayer("https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png", {
        maxZoom: 18,
        attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">国土地理院</a>',
      }).addTo(map);

      roadLayerRef.current = L.layerGroup().addTo(map);
      routeLayerRef.current = L.layerGroup().addTo(map);
      repLayerRef.current = L.layerGroup().addTo(map);
      pinLayerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;

      map.on("click", (ev: LeafletType.LeafletMouseEvent) => {
        const { lat, lng } = ev.latlng;
        if (modeRef.current === "report") {
          openReportModal(lat, lng);
          return;
        }
        if (modeRef.current === "start") {
          sPRef.current = { lat, lon: lng };
        } else {
          gPRef.current = { lat, lon: lng };
        }
        updatePins();
        if (modeRef.current === "start" && !gPRef.current) {
          setMode("goal");
          setStatus("地図をタップして【目的地】を設定してください。");
        }
      });

      await loadReportsFromApi();
    })();

    return () => {
      mounted = false;
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, []);

  // アメダス雨量取得
  const fetchRain = async (lat: number, lon: number) => {
    if (!amedasTableRef.current) {
      amedasTableRef.current = await (await fetch(J_AMEDAS + "const/amedastable.json")).json();
    }
    const table = amedasTableRef.current!;
    const t = (await (await fetch(J_AMEDAS + "data/latest_time.txt")).text()).trim().replace(/[-:T]/g, "").slice(0, 12);
    const m = await (await fetch(`${J_AMEDAS}data/map/${t}00.json`)).json();
    let best: { rain: number; name: string; km: number } | null = null;
    let bd = 1e12;
    for (const id in m) {
      const p = m[id].precipitation1h;
      if (!p || p[0] == null || !table[id]) continue;
      const s = table[id];
      const sl = s.lat[0] + s.lat[1] / 60;
      const so = s.lon[0] + s.lon[1] / 60;
      const d = dist({ lat, lon }, { lat: sl, lon: so });
      if (d < bd) {
        bd = d;
        best = { rain: p[0], name: s.kjName, km: d / 1000 };
      }
    }
    return best;
  };

  const handleGetRain = async () => {
    if (!mapRef.current) return;
    const c = mapRef.current.getCenter();
    setStatus("気象庁アメダスから雨量を取得中...");
    try {
      const r = await fetchRain(c.lat, c.lng);
      if (r) {
        setRain(r.rain);
        setStatus(`最寄り観測所「${r.name}」(約${r.km.toFixed(1)}km)の降水量: ${r.rain} mm/h`);
      } else throw new Error();
    } catch {
      setStatus("雨量の取得に失敗しました。手動で入力してください。");
    }
  };

  const handleGetWind = async () => {
    if (!mapRef.current) return;
    const c = mapRef.current.getCenter();
    setStatus("Open-Meteoから風データを取得中...");
    try {
      const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lng}&current_weather=true`);
      const data = await res.json();
      const speed = data.current_weather.windspeed;
      const dir = data.current_weather.winddirection;
      const dirs = ["北", "北北東", "北東", "東北東", "東", "東南東", "南東", "南南東", "南", "南南西", "南西", "西南西", "西", "西北西", "北西", "北北西"];
      const dName = dirs[Math.round((((dir % 360) + 360) % 360) / 22.5) % 16];
      setWind({ speed, dir, dirName: `${dName} (${dir}°)` });
      setStatus(`風データを取得しました: ${speed}m/s. ルート検索時に風下への飛散を考慮します。`);
    } catch {
      setStatus("風データの取得に失敗しました。");
    }
  };

  const handleToggleRadar = async () => {
    const L = LRef.current;
    const map = mapRef.current;
    if (!L || !map) return;

    if (radarLayerRef.current) {
      map.removeLayer(radarLayerRef.current);
      radarLayerRef.current = null;
      setRadarActive(false);
      setStatus("雨雲レーダーをオフにしました。");
    } else {
      setStatus("気象庁から雨雲レーダーを取得中...");
      try {
        const res = await fetch("https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N1.json");
        const times = await res.json();
        const latest = times[0].basetime;
        const valid = times[0].validtime;
        radarLayerRef.current = L.tileLayer(
          `https://www.jma.go.jp/bosai/jmatile/data/nowc/${latest}/none/${valid}/surf/hrpns/{z}/{x}/{y}.png`,
          { maxZoom: 18, opacity: 0.65, attribution: "気象庁 ナウキャスト" }
        ).addTo(map);
        setRadarActive(true);
        setStatus("雨雲レーダーを表示しました。");
      } catch {
        setStatus("雨雲レーダーの取得に失敗しました。");
      }
    }
  };

  // 場所検索
  const handleSearch = async () => {
    const q = searchQuery.trim();
    if (!q || !mapRef.current) return;
    setSearching(true);
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}`);
      const data = await res.json();
      if (data && data.length > 0) {
        const lat = parseFloat(data[0].lat);
        const lon = parseFloat(data[0].lon);
        const title = data[0].display_name.split(",")[0];
        mapRef.current.setView([lat, lon], 16);
        sPRef.current = { lat, lon };
        updatePins();
        setStatus(`「${title}」を出発地に設定しました。目的地をタップしてください。`);
        setMode("goal");
      } else {
        setStatus("場所が見つかりませんでした。別のキーワードでお試しください。");
      }
    } catch {
      setStatus("検索中にエラーが発生しました。");
    } finally {
      setSearching(false);
    }
  };

  // 写真選択・圧縮
  const handlePhotoChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (ev) => {
        if (typeof ev.target?.result === "string") {
          setReportPhotoPreview(ev.target.result);
        }
      };
      reader.readAsDataURL(file);
    } else {
      setReportPhotoPreview("");
    }
  };

  const compressImage = (dataUrl: string, maxSize = 400): Promise<string> => {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        let w = img.width;
        let h = img.height;
        if (w > maxSize || h > maxSize) {
          if (w > h) {
            h = Math.round((h * maxSize) / w);
            w = maxSize;
          } else {
            w = Math.round((w * maxSize) / h);
            h = maxSize;
          }
        }
        const cvs = document.createElement("canvas");
        cvs.width = w;
        cvs.height = h;
        cvs.getContext("2d")?.drawImage(img, 0, 0, w, h);
        resolve(cvs.toDataURL("image/jpeg", 0.6));
      };
      img.src = dataUrl;
    });
  };

  const handleSubmitReport = async () => {
    if (!tempReportLoc) return;
    setSubmittingReport(true);

    const t = new Date(reportTime).getTime() || Date.now();
    const comment = reportComment.trim();
    let photoBase64: string | undefined = undefined;
    if (reportPhotoPreview && reportPhotoPreview.startsWith("data:image")) {
      photoBase64 = await compressImage(reportPhotoPreview);
    }

    const payload: ReportItem = {
      lat: tempReportLoc.lat,
      lon: tempReportLoc.lon,
      rain: Number(reportRain) || 0,
      t,
      comment,
      ...(photoBase64 ? { photo: photoBase64 } : {}),
    };

    setModalOpen(false);
    setTempReportLoc(null);
    setStatus("報告を送信しています...");

    try {
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error();
      await loadReportsFromApi();
      setStatus("水ハネ報告を追加しました。ピンをタップで削除できます。");
    } catch {
      setStatus("報告の追加に失敗しました。");
    } finally {
      setSubmittingReport(false);
    }
  };

  const handleHere = () => {
    if (!navigator.geolocation || !mapRef.current) {
      setStatus("位置情報が使えません。地図をタップして報告してください。");
      return;
    }
    setStatus("位置情報を取得中...");
    navigator.geolocation.getCurrentPosition(
      (p) => {
        mapRef.current?.setView([p.coords.latitude, p.coords.longitude], 17);
        openReportModal(p.coords.latitude, p.coords.longitude);
      },
      () => setStatus("位置情報を取得できませんでした。"),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  const handleClearAll = async () => {
    setStatus("すべての報告を消去中...");
    try {
      const res = await fetch("/api/reports", { method: "DELETE" });
      if (!res.ok) throw new Error();
      reportsRef.current = [];
      drawReports();
      routeLayerRef.current?.clearLayers();
      roadLayerRef.current?.clearLayers();
      setResults(null);
      setStatus("すべての報告を消去しました。");
    } catch {
      setStatus("消去中にエラーが発生しました。");
    }
  };

  // 道路データ読み込み & ルート探索
  const nearestEdge = (G: GraphData, lat: number, lon: number): RoadEdge | null => {
    let b: RoadEdge | null = null;
    let bd = 1e12;
    const kx = 111320 * Math.cos((lat * Math.PI) / 180);
    const ky = 110540;
    for (const e of G.edges) {
      const a = G.nodes.get(e.a)!;
      const c = G.nodes.get(e.b)!;
      const ax = (a.lon - lon) * kx, ay = (a.lat - lat) * ky;
      const cx = (c.lon - lon) * kx, cy = (c.lat - lat) * ky;
      const dx = cx - ax, dy = cy - ay;
      let t = -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1);
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < bd) {
        bd = d;
        b = e;
      }
    }
    return bd <= SNAP_M ? b : null;
  };

  const nearestNode = (G: GraphData, lat: number, lon: number): string | null => {
    let b: string | null = null;
    let bd = 1e12;
    G.nodes.forEach((n, id) => {
      const d = dist({ lat, lon }, n);
      if (d < bd) {
        bd = d;
        b = id;
      }
    });
    return b;
  };

  const loadRoads = async (p: LatLon, q: LatLon): Promise<GraphData> => {
    const m = 0.003;
    const S = Math.min(p.lat, q.lat) - m;
    const N = Math.max(p.lat, q.lat) + m;
    const W = Math.min(p.lon, q.lon) - m * 1.2;
    const E = Math.max(p.lon, q.lon) + m * 1.2;
    if (N - S > 0.02 || E - W > 0.025) throw new Error("far");

    const x0 = lon2tx(W), x1 = lon2tx(E), y0 = lat2ty(N), y1 = lat2ty(S);
    const jobs: { x: number; y: number }[] = [];
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) jobs.push({ x, y });
    }

    const els: { nodes: string[]; geometry: LatLon[] }[] = [];
    await Promise.all(
      jobs.map(async ({ x, y }) => {
        let lines: [number, number][][] | null = null;
        try {
          const r = await fetch(`${RD}${Z}/${x}/${y}.geojson`);
          if (r.ok) {
            lines = [];
            for (const f of (await r.json()).features || []) {
              if (!f.geometry) continue;
              if (f.geometry.type === "LineString") lines.push(f.geometry.coordinates);
              else if (f.geometry.type === "MultiLineString") lines.push(...f.geometry.coordinates);
            }
          }
        } catch {}

        if (!lines) {
          try {
            const r = await fetch(`${VT}${Z}/${x}/${y}.pbf`);
            if (r.ok) {
              const L = decodeTile(new Uint8Array(await r.arrayBuffer()));
              lines = [];
              if (L.road) {
                for (const F of L.road.features) {
                  if (F.type !== 2) continue;
                  for (const ln of featLines(F)) {
                    lines.push(ln.map(([px, py]) => [tx2lon(x + px / L.road.extent), ty2lat(y + py / L.road.extent)]));
                  }
                }
              }
            }
          } catch {}
        }

        if (lines) {
          for (const ln of lines) {
            if (ln.length < 2) continue;
            const nodes: string[] = [];
            const geometry: LatLon[] = [];
            for (const [lon, lat] of ln) {
              const id = Math.round(lat * 2e5) + "," + Math.round(lon * 2e5);
              if (nodes[nodes.length - 1] === id) continue;
              nodes.push(id);
              geometry.push({ lat, lon });
            }
            if (nodes.length > 1) els.push({ nodes, geometry });
          }
        }
      })
    );

    if (!els.length) throw new Error("no_data");

    const G: GraphData = { nodes: new Map(), edges: [], adj: new Map() };
    roadLayerRef.current?.clearLayers();

    for (const w of els) {
      for (let i = 0; i < w.nodes.length; i++) {
        const id = w.nodes[i];
        if (!G.nodes.has(id)) {
          G.nodes.set(id, { lat: w.geometry[i].lat, lon: w.geometry[i].lon });
          G.adj.set(id, []);
        }
      }
      for (let i = 1; i < w.nodes.length; i++) {
        const a = w.nodes[i - 1];
        const b = w.nodes[i];
        const na = G.nodes.get(a)!;
        const nb = G.nodes.get(b)!;
        const e: RoadEdge = {
          k: a < b ? `${a}-${b}` : `${b}-${a}`,
          a,
          b,
          len: dist(na, nb),
          r: 0,
          mid: { lat: (na.lat + nb.lat) / 2, lon: (na.lon + nb.lon) / 2 },
        };
        G.edges.push(e);
        G.adj.get(a)!.push({ to: b, e });
        G.adj.get(b)!.push({ to: a, e });
      }
    }

    reportsRef.current.forEach((r) => {
      const e = nearestEdge(G, r.lat, r.lon);
      r.e = e ? e.k : null;
    });

    return G;
  };

  const dijkstra = (G: GraphData, startId: string, goalId: string, wFn: (e: RoadEdge) => number) => {
    const d = new Map<string, number>([[startId, 0]]);
    const prev = new Map<string, { from: string; e: RoadEdge }>();
    const h: [number, string][] = [[0, startId]];

    while (h.length) {
      const [du, u] = popHeap(h);
      if (du > (d.get(u) ?? 1e18)) continue;
      if (u === goalId) break;
      for (const { to, e } of G.adj.get(u) || []) {
        const nd = du + wFn(e);
        if (nd < (d.get(to) ?? 1e18)) {
          d.set(to, nd);
          prev.set(to, { from: u, e });
          pushHeap(h, [nd, to]);
        }
      }
    }
    if (!prev.has(goalId)) return null;
    const nodes = [goalId];
    const edges: RoadEdge[] = [];
    let c = goalId;
    while (c !== startId) {
      const p = prev.get(c)!;
      edges.push(p.e);
      c = p.from;
      nodes.push(c);
    }
    return { nodes: nodes.reverse(), edges };
  };

  const handleSearchRoute = async () => {
    const L = LRef.current;
    if (!L || !sPRef.current || !gPRef.current) {
      setStatus("出発地と目的地を指定してください。");
      return;
    }

    setStatus("道路データを取得しています...");
    let G: GraphData;
    try {
      G = await loadRoads(sPRef.current, gPRef.current);
      graphRef.current = G;
    } catch {
      setStatus("範囲が広すぎるか、道路データが取得できません。距離を近づけてください。");
      return;
    }

    const startId = nearestNode(G, sPRef.current.lat, sPRef.current.lon);
    const goalId = nearestNode(G, gPRef.current.lat, gPRef.current.lon);
    if (!startId || !goalId) {
      setStatus("道路が見つかりません。");
      return;
    }

    setStatus("ルートと危険度を計算中...");
    const now = Date.now();
    for (const e of G.edges) e.r = 0;

    const wRad = ((wind.dir + 180) * Math.PI) / 180;
    const shiftM = wind.speed * 1.5;
    const dy = (shiftM / 110540) * Math.cos(wRad);
    const dx = (shiftM / 111320) * Math.sin(wRad);
    const effectRad = RAD + shiftM;

    for (const r of reportsRef.current) {
      if (r.rain > rain && r.rain > 0) continue;
      const w = Math.pow(0.5, (now - r.t) / 36e5 / HALF);
      const shifted = { lat: r.lat + dy, lon: r.lon + dx };
      for (const e of G.edges) {
        const d = dist(e.mid, shifted);
        if (d < effectRad) e.r += w * (1 - d / effectRad);
      }
    }

    roadLayerRef.current?.clearLayers();
    for (const e of G.edges) {
      let col = "#cfdcea", w = 2, op = 0.5;
      if (e.r > 0) {
        col = e.r >= 1.0 ? "#e53935" : e.r >= 0.3 ? "#fb9a1c" : "#f6d84a";
        w = 4;
        op = 0.8;
      }
      const na = G.nodes.get(e.a)!;
      const nb = G.nodes.get(e.b)!;
      L.polyline(
        [
          [na.lat, na.lon],
          [nb.lat, nb.lon],
        ],
        { color: col, weight: w, opacity: op, interactive: false }
      ).addTo(roadLayerRef.current!);
    }

    routeLayerRef.current?.clearLayers();
    const ALPHA = 20;
    const sp = dijkstra(G, startId, goalId, (e) => e.len);
    const ap = dijkstra(G, startId, goalId, (e) => e.len * (1 + ALPHA * e.r));

    if (!sp) {
      setStatus("経路が見つかりませんでした。");
      return;
    }

    L.polyline(
      sp.nodes.map((id) => {
        const n = G.nodes.get(id)!;
        return [n.lat, n.lon] as [number, number];
      }),
      { color: "#6b7977", weight: 5, dashArray: "4 6" }
    ).addTo(routeLayerRef.current!);

    if (ap) {
      L.polyline(
        ap.nodes.map((id) => {
          const n = G.nodes.get(id)!;
          return [n.lat, n.lon] as [number, number];
        }),
        { color: "#1769d2", weight: 6, opacity: 0.9 }
      ).addTo(routeLayerRef.current!);
    }

const fmt = (d: number) => (d >= 1000 ? (d / 1000).toFixed(2) + " km" : Math.round(d) + " m");
    const shortDist = sp.edges.reduce((sum, e) => sum + e.len, 0);
    const avoidDist = ap ? ap.edges.reduce((sum, e) => sum + e.len, 0) : shortDist;

    // 危険度の合計を計算
    const shortRisk = sp.edges.reduce((sum, e) => sum + e.r, 0);
    const avoidRisk = ap ? ap.edges.reduce((sum, e) => sum + e.r, 0) : shortRisk;

    setResults({
      shortText: fmt(shortDist),
      avoidText: fmt(avoidDist),
    });

    // 状況に応じたおすすめ一言コメントを作成
    let advice = "";
    if (shortRisk <= 0.01) {
      advice = "✨ 最短ルート上に水ハネの危険はありません！そのまま快適に進めます。";
    } else {
      const diffDist = Math.max(0, avoidDist - shortDist);
      const diffMin = Math.max(1, Math.round(diffDist / 80)); // 徒歩80m/分で換算
      const reduction = Math.max(0, Math.round(((shortRisk - avoidRisk) / shortRisk) * 100));

      if (reduction >= 10) {
        if (diffDist < 20) {
          advice = `💡 ほぼ同じ距離（+${Math.round(diffDist)}m）で、水ハネ危険度を ${reduction}% 減らせます！`;
        } else {
          advice = `💡 ＋約${diffMin}分（+${Math.round(diffDist)}m）遠回りするだけで、水ハネ危険度を ${reduction}% 減らせます！`;
        }
      } else {
        advice = "⚠️ 近くに迂回路がないため同じルートになります。車の通過に気をつけて進んでください！";
      }
    }

    setStatus(advice);
  };

  const arrowDeg = (wind.dir + 180) % 360;
  const arrowColor = wind.speed > 8 ? "#e53935" : wind.speed > 3 ? "#fb8c00" : wind.speed > 0 ? "#1e88e5" : "#cbd3da";

  return (
    <>
      <style>{`
        :root { --prm: #1769d2; --bg: #f4f8fc; --card: #fff; --text: #1f2933; --sub: #65717b; --border: #cbd3da; }
        * { box-sizing: border-box; }
        body { margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; color: var(--text); background: var(--bg); overflow: hidden; }
        #map { position: absolute; inset: 0; width: 100%; height: 100%; }
        #panel {
          position: absolute; top: 12px; left: 12px; z-index: 1000;
          width: min(360px, calc(100vw - 24px)); max-height: calc(100vh - 24px);
          background: var(--card); border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.2);
          display: flex; flex-direction: column; overflow: hidden;
        }
        .panel-header { padding: 12px 16px; background: var(--prm); color: white; font-weight: bold; font-size: 16px; display: flex; justify-content: space-between; align-items: center; }
        .panel-content { padding: 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 16px; }
        .tabs { display: flex; gap: 8px; }
        .tabs button {
          flex: 1; padding: 8px 4px; font-size: 13px; border: 1px solid var(--border);
          background: #f6f8fa; border-radius: 8px; cursor: pointer; transition: 0.2s; color: var(--text);
        }
        .tabs button.active { background: var(--prm); color: white; border-color: var(--prm); }
        .btn {
          padding: 8px 12px; font-size: 13px; border: 1px solid var(--border);
          background: #f6f8fa; border-radius: 8px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        }
        .btn:hover { background: #eaf1f7; }
        .btn.primary { background: var(--prm); color: white; border-color: var(--prm); font-weight: bold; padding: 12px; font-size: 15px; width: 100%; }
        .btn.primary:hover { background: #1254a8; }
        .btn.active-toggle { background: #4caf50; color: white; border-color: #4caf50; }
        .section { background: #f9fbfd; border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
        .section-title { font-size: 12px; color: var(--sub); font-weight: bold; margin-bottom: 8px; text-transform: uppercase; }
        .weather-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        .weather-row input { width: 60px; padding: 4px; border: 1px solid var(--border); border-radius: 4px; text-align: right; }
        #compass-svg { width: 50px; height: 50px; flex-shrink: 0; }
        .wind-info { flex: 1; font-size: 13px; line-height: 1.4; }
        .wind-info b { font-size: 15px; color: var(--prm); }
        #status { font-size: 13px; padding: 10px; background: #e3f0fb; border-radius: 8px; color: #0d47a1; line-height: 1.5; }
        .result-row { display: flex; justify-content: space-between; font-size: 13px; padding: 4px 0; border-bottom: 1px dashed var(--border); }
        .result-row:last-child { border-bottom: none; }
        .color-box { display: inline-block; width: 12px; height: 12px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }
      `}</style>

      <div id="map" ref={mapContainerRef} />

      <div id="panel">
        <div className="panel-header">
          <span>💧 水ハネ回避マップ</span>
        </div>
        <div className="panel-content">
          <div>
            <div className="section-title">0. 場所を検索して出発地に設定</div>
            <div style={{ display: "flex", gap: "8px" }}>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSearch()}
                placeholder="例: 金沢駅"
                style={{ flex: 1, padding: "8px", border: "1px solid var(--border)", borderRadius: "8px", fontFamily: "inherit", fontSize: "13px" }}
              />
              <button className="btn primary" onClick={handleSearch} style={{ width: "auto", padding: "8px 12px", fontSize: "13px" }}>
                {searching ? "検索中..." : "検索"}
              </button>
            </div>
          </div>

          <div>
            <div className="section-title">1. 地図タップの動作</div>
            <div className="tabs">
              <button
                className={mode === "start" ? "active" : ""}
                onClick={() => {
                  setMode("start");
                  setStatus("地図をタップして【出発地】を設定してください。");
                }}
              >
                出発地
              </button>
              <button
                className={mode === "goal" ? "active" : ""}
                onClick={() => {
                  setMode("goal");
                  setStatus("地図をタップして【目的地】を設定してください。");
                }}
              >
                目的地
              </button>
              <button
                className={mode === "report" ? "active" : ""}
                onClick={() => {
                  setMode("report");
                  setStatus("地図をタップして水たまり(水ハネ危険箇所)を追加できます。既存のピンをタップで削除。");
                }}
              >
                水たまり追加/削除
              </button>
            </div>
            <div style={{ marginTop: "8px", display: "flex", gap: "8px" }}>
              <button className="btn" onClick={handleHere} style={{ flex: 1 }}>
                現在地から報告
              </button>
              <button className="btn" onClick={handleClearAll}>
                報告全消去
              </button>
            </div>
          </div>

          <div className="section">
            <div className="section-title">2. 気象・風の状況</div>
            <div className="weather-row" style={{ marginBottom: "12px" }}>
              <div style={{ fontSize: "13px" }}>
                雨量:{" "}
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={rain}
                  onChange={(e) => setRain(parseFloat(e.target.value) || 0)}
                />{" "}
                mm/h
              </div>
              <button className="btn" onClick={handleGetRain}>
                気象庁取得
              </button>
            </div>
            <div className="weather-row">
              <div className="wind-info">
                <div>
                  風速: <b>{wind.speed || "-"}</b> m/s
                </div>
                <div>
                  風向: <b>{wind.dirName}</b>
                </div>
                <button className="btn" onClick={handleGetWind} style={{ marginTop: "6px", padding: "4px 8px" }}>
                  風を取得
                </button>
              </div>
              <svg id="compass-svg" viewBox="0 0 76 76">
                <circle cx="38" cy="38" r="35" fill="#fff" stroke="#b6c9dc" strokeWidth="2" />
                <text x="38" y="14" textAnchor="middle" fontSize="10" fill="#65717b" fontWeight="bold">
                  北
                </text>
                <g style={{ transformOrigin: "38px 38px", transition: "transform 0.3s", transform: `rotate(${arrowDeg}deg)` }}>
                  <path d="M38 18 L46 38 L41 38 L41 56 L35 56 L35 38 L30 38 Z" fill={arrowColor} stroke="#fff" strokeWidth="1" />
                </g>
              </svg>
            </div>
            <button className={`btn ${radarActive ? "active-toggle" : ""}`} onClick={handleToggleRadar} style={{ width: "100%", marginTop: "12px" }}>
              雨雲レーダー (ナウキャスト) ☁️
            </button>
          </div>

          <div>
            <div className="section-title">3. ルート検索</div>
            <button className="btn primary" onClick={handleSearchRoute}>
              回避ルートを検索
            </button>
            {results && (
              <div style={{ marginTop: "12px" }}>
                <div className="result-row">
                  <span>
                    <span className="color-box" style={{ background: "#6b7977" }} />
                    最短ルート
                  </span>
                  <b>{results.shortText}</b>
                </div>
                <div className="result-row">
                  <span>
                    <span className="color-box" style={{ background: "#1769d2" }} />
                    回避ルート
                  </span>
                  <b style={{ color: "var(--prm)" }}>{results.avoidText}</b>
                </div>
                <div style={{ fontSize: "11px", color: "var(--sub)", marginTop: "4px" }}>
                  ※地図上の道路色は危険度(黄:少, 橙:中, 赤:多)を示します。
                </div>
              </div>
            )}
          </div>

          <div id="status">{status}</div>
        </div>
      </div>

      {modalOpen && (
        <div
          style={{
            display: "flex",
            position: "fixed",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
            background: "rgba(0,0,0,0.5)",
            zIndex: 2000,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <div
            style={{
              background: "white",
              padding: "20px",
              borderRadius: "12px",
              width: "90%",
              maxWidth: "400px",
              display: "flex",
              flexDirection: "column",
              gap: "12px",
              boxShadow: "0 10px 25px rgba(0,0,0,0.3)",
            }}
          >
            <h3 style={{ margin: 0, color: "var(--text)" }}>💧 水ハネを報告する</h3>

            <div>
              <label style={{ fontSize: "12px", color: "var(--sub)", fontWeight: "bold" }}>発生日時</label>
              <input
                type="datetime-local"
                value={reportTime}
                onChange={(e) => setReportTime(e.target.value)}
                style={{ width: "100%", padding: "8px", border: "1px solid var(--border)", borderRadius: "8px", fontFamily: "inherit", marginTop: "4px" }}
              />
            </div>

            <div>
              <label style={{ fontSize: "12px", color: "var(--sub)", fontWeight: "bold" }}>その時の雨量 (mm/h)</label>
              <div style={{ display: "flex", gap: "8px", marginTop: "4px" }}>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={reportRain}
                  onChange={(e) => setReportRain(parseFloat(e.target.value) || 0)}
                  style={{ flex: 1, padding: "8px", border: "1px solid var(--border)", borderRadius: "8px", fontFamily: "inherit" }}
                />
                <button
                  className="btn"
                  onClick={async () => {
                    if (!tempReportLoc) return;
                    setFetchingReportRain(true);
                    try {
                      const r = await fetchRain(tempReportLoc.lat, tempReportLoc.lon);
                      if (r) setReportRain(r.rain);
                    } finally {
                      setFetchingReportRain(false);
                    }
                  }}
                >
                  {fetchingReportRain ? "取得中..." : "気象庁取得"}
                </button>
              </div>
            </div>

            <div>
              <label style={{ fontSize: "12px", color: "var(--sub)", fontWeight: "bold" }}>感想・状況（口コミ）</label>
              <textarea
                rows={3}
                value={reportComment}
                onChange={(e) => setReportComment(e.target.value)}
                placeholder="例: 道路が狭すぎて車から水ハネを受けた！"
                style={{ width: "100%", padding: "8px", border: "1px solid var(--border)", borderRadius: "8px", resize: "none", fontFamily: "inherit", marginTop: "4px" }}
              />
            </div>

            <div>
              <label style={{ fontSize: "12px", color: "var(--sub)", fontWeight: "bold" }}>写真 (任意)</label>
              <input type="file" accept="image/*" onChange={handlePhotoChange} style={{ width: "100%", fontSize: "13px", marginTop: "4px" }} />
              {reportPhotoPreview && (
                <img
                  src={reportPhotoPreview}
                  alt="プレビュー"
                  style={{ display: "block", maxWidth: "100%", maxHeight: "200px", marginTop: "8px", borderRadius: "8px", border: "1px solid var(--border)", objectFit: "contain" }}
                />
              )}
            </div>

            <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
              <button
                className="btn"
                style={{ flex: 1 }}
                onClick={() => {
                  setModalOpen(false);
                  setTempReportLoc(null);
                }}
              >
                キャンセル
              </button>
              <button className="btn primary" style={{ flex: 1, padding: "8px" }} disabled={submittingReport} onClick={handleSubmitReport}>
                {submittingReport ? "送信中..." : "報告する"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
