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
const [results, setResults] = useState<{
    shortText: string;
    avoidText: string;
    shortMin: number;
    avoidMin: number;
    shortCount: number;
    avoidCount: number;
    reduction: number;
    diffDist: number;
    diffMin: number;
    hasDetour: boolean;
    shortCoords: [number, number][];
    avoidCoords: [number, number][];
  } | null>(null);

  // 新UI用ステート
  const [activeTab, setActiveTab] = useState<"map" | "route" | "weather">("route");
  const [panelOpen, setPanelOpen] = useState(true);
  const [selectedRoute, setSelectedRoute] = useState<"avoid" | "short">("avoid");
  const [mapStyle, setMapStyle] = useState<"light" | "std">("light");
  const [showHelp, setShowHelp] = useState(false);
  const [hasStart, setHasStart] = useState(false);
  const [hasGoal, setHasGoal] = useState(false);
  const [startLabel, setStartLabel] = useState("");
  const [goalLabel, setGoalLabel] = useState("");
  // 報告モーダル用ステート
  const [modalOpen, setModalOpen] = useState(false);
  const [tempReportLoc, setTempReportLoc] = useState<LatLon | null>(null);
  const [reportTime, setReportTime] = useState("");
  const [reportRain, setReportRain] = useState<number>(0);
  const [reportComment, setReportComment] = useState("");
  const [reportPhotoPreview, setReportPhotoPreview] = useState("");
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
    if (sRef.current) {
      L.marker([sRef.current.lat, sRef.current.lon])
        .bindTooltip("出発", { permanent: true, direction: "top" })
        .addTo(pinLayer);
    }
    if (gRef.current) {
      L.marker([gRef.current.lat, gRef.current.lon])
        .bindTooltip("到着", { permanent: true, direction: "top" })
        .addTo(pinLayer);
    }
    setHasStart(Boolean(sRef.current));
    setHasGoal(Boolean(gRef.current));
  };

  // パネル開閉時に地図サイズを自動調整
  useEffect(() => {
    const timer = setTimeout(() => {
      mapRef.current?.invalidateSize();
    }, 220);
    return () => clearTimeout(timer);
  }, [panelOpen]);

  // 選択中ルートを青実線、非選択ルートをグレー破線で描画
  useEffect(() => {
    const L = LRef.current;
    const layer = routeLayerRef.current;
    if (!L || !layer) return;
    layer.clearLayers();
    if (!results) return;

    const drawLine = (coords: [number, number][], active: boolean) => {
      if (coords.length === 0) return;
      L.polyline(
        coords,
        active
          ? { color: "#2F7CF6", weight: 5, opacity: 0.95 }
          : { color: "#8C9BA5", weight: 4, opacity: 0.85, dashArray: "6 6" }
      ).addTo(layer);
    };

    if (selectedRoute === "avoid") {
      drawLine(results.shortCoords, false);
      drawLine(results.avoidCoords, true);
    } else {
      drawLine(results.avoidCoords, false);
      drawLine(results.shortCoords, true);
    }
  }, [results, selectedRoute]);

  const handleSwapPoints = () => {
    if (!sRef.current && !gRef.current) return;
    const tmp = sRef.current;
    sRef.current = gRef.current;
    gRef.current = tmp;
    const tmpLabel = startLabel;
    setStartLabel(goalLabel);
    setGoalLabel(tmpLabel);
    updatePins();
    setResults(null);
    routeLayerRef.current?.clearLayers();
    setStatus("出発地と目的地を入れ替えました。");
  };

  const handleLocateMe = () => {
    if (!navigator.geolocation || !mapRef.current) {
      setStatus("位置情報を使えません。地図を動かして確認してください。");
      return;
    }
    setStatus("現在地へ移動中...");
    navigator.geolocation.getCurrentPosition(
      (p) => {
        mapRef.current?.setView([p.coords.latitude, p.coords.longitude], 16);
        setStatus("現在地へ移動しました。");
      },
      () => setStatus("位置情報を取得できませんでした。"),
      { enableHighAccuracy: true, timeout: 10000 }
    );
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
      L.control.scale({ imperial: false, position: "bottomleft" }).addTo(map);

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
        sRef.current = { lat, lon: lng };
        setStartLabel("地図上の地点"); // ← 追加
      } else {
        gRef.current = { lat, lon: lng };
        setGoalLabel("地図上の地点"); // ← 追加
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
        setStartLabel(title); // 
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
      setResults(null);
      return;
    }

    const toCoords = (nodeIds: string[]) =>
      nodeIds.map((id) => {
        const n = G.nodes.get(id)!;
        return [n.lat, n.lon] as [number, number];
      });

    const shortCoords = toCoords(sp.nodes);
    const avoidCoords = ap ? toCoords(ap.nodes) : shortCoords;

    const fmt = (d: number) => (d >= 1000 ? (d / 1000).toFixed(2) + " km" : Math.round(d) + " m");
    const shortDist = sp.edges.reduce((sum, e) => sum + e.len, 0);
    const avoidDist = ap ? ap.edges.reduce((sum, e) => sum + e.len, 0) : shortDist;
    const shortMin = Math.max(1, Math.round(shortDist / 80));
    const avoidMin = Math.max(1, Math.round(avoidDist / 80));

    // 危険度の合計を計算
    const shortRisk = sp.edges.reduce((sum, e) => sum + e.r, 0);
    const avoidRisk = ap ? ap.edges.reduce((sum, e) => sum + e.r, 0) : shortRisk;

    // 経路上に影響する有効な水はね報告の件数をカウント
    const countHazards = (edges: RoadEdge[]) => {
      let count = 0;
      for (const r of reportsRef.current) {
        if (r.rain > rain && r.rain > 0) continue;
        const shifted = { lat: r.lat + dy, lon: r.lon + dx };
        if (edges.some((e) => dist(e.mid, shifted) < effectRad)) {
          count++;
        }
      }
      return count;
    };
    const shortCount = countHazards(sp.edges);
    const avoidCount = ap ? countHazards(ap.edges) : shortCount;

    const diffDist = Math.max(0, avoidDist - shortDist);
    const diffMin = Math.max(1, Math.round(diffDist / 80));
    const reduction =
      shortRisk > 0.01
        ? Math.max(0, Math.round(((shortRisk - avoidRisk) / shortRisk) * 100))
        : 0;
    const hasDetour = Boolean(ap) && (reduction >= 10 || avoidCount < shortCount);

    setResults({
      shortText: fmt(shortDist),
      avoidText: fmt(avoidDist),
      shortMin,
      avoidMin,
      shortCount,
      avoidCount,
      reduction,
      diffDist,
      diffMin,
      hasDetour,
      shortCoords,
      avoidCoords,
    });
    setSelectedRoute(hasDetour ? "avoid" : "short");

    // 状況に応じたおすすめ一言コメントを作成
    let advice = "";
    if (shortRisk <= 0.01) {
      advice = "最短ルート上に水ハネの危険はありません。そのまま快適に進めます。";
    } else if (hasDetour) {
      if (diffDist < 20) {
        advice = `ほぼ同じ距離（+${Math.round(diffDist)}m）で、水ハネ危険度を ${reduction}% 減らせます。`;
      } else {
        advice = `＋約${diffMin}分（+${Math.round(diffDist)}m）遠回りするだけで、水ハネ危険度を ${reduction}% 減らせます。`;
      }
    } else {
      advice = `すべてを避けるルートが見つかりません。最短ルート上に水はね警戒箇所が ${shortCount}か所あります。`;
    }

    setStatus(advice);const arrowDeg = (wind.dir + 180) % 360;
  };

 const arrowDeg = (wind.dir + 180) % 360;
  const ws = wind.speed ?? 0;
  const arrowColor =
    ws >= 7 ? "#d95a3a" : ws >= 3 ? "#f59e0b" : ws > 0 ? "#0d8a8a" : "#64748b";

  return (
    <div className="app-root">
      <style>{`
        :root {
          --brand: #0d8a8a;
          --brand-hover: #0a7373;
          --brand-soft: #edf7f7;
          --surface: #ffffff;
          --muted: #f4f7f8;
          --border: #e5ebef;
          --text: #1f2933;
          --sub: #64748b;
          --hazard: #d95a3a;
          --route-active: #2f7cf6;
          --route-sub: #8c9ba5;
        }
        * { box-sizing: border-box; }
        body {
          margin: 0;
          padding: 0;
          font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
          color: var(--text);
          background: var(--surface);
        }
        .app-root {
          height: 100dvh;
          width: 100%;
          display: flex;
          flex-direction: column;
          overflow: hidden;
          background: var(--surface);
        }

        /* ヘッダー */
        .topbar {
          height: 58px;
          flex-shrink: 0;
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 0 18px;
          background: var(--surface);
          border-bottom: 1px solid var(--border);
          z-index: 1200;
        }
        .brand {
          display: flex;
          align-items: center;
          gap: 9px;
          font-weight: 800;
          font-size: 18px;
          color: var(--text);
          letter-spacing: -0.02em;
          white-space: nowrap;
        }
        .brand-mark {
          width: 30px;
          height: 30px;
          border-radius: 50%;
          background: var(--brand);
          display: flex;
          align-items: center;
          justify-content: center;
          color: #fff;
        }
        .nav-tabs {
          display: flex;
          align-items: stretch;
          height: 100%;
          gap: 6px;
        }
        .nav-tab {
          border: none;
          background: transparent;
          color: var(--sub);
          font-size: 13px;
          font-weight: 600;
          padding: 0 14px;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 6px;
          border-bottom: 2.5px solid transparent;
          transition: color 0.15s, border-color 0.15s;
          white-space: nowrap;
        }
        .nav-tab:hover { color: var(--text); }
        .nav-tab.active {
          color: var(--brand);
          border-bottom-color: var(--brand);
        }
        .top-actions {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .icon-btn {
          width: 34px;
          height: 34px;
          border-radius: 50%;
          border: none;
          background: transparent;
          color: var(--sub);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background 0.15s, color 0.15s;
        }
        .icon-btn:hover { background: var(--muted); color: var(--text); }
        .report-cta {
          border: none;
          background: var(--brand);
          color: #fff;
          font-weight: 700;
          font-size: 13px;
          padding: 9px 15px;
          border-radius: 999px;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 6px;
          white-space: nowrap;
          transition: background 0.15s;
        }
        .report-cta:hover { background: var(--brand-hover); }

        /* 本体 2カラム */
        .workspace {
          flex: 1;
          min-height: 0;
          display: flex;
          position: relative;
        }
        .sidebar {
          width: 356px;
          flex-shrink: 0;
          background: var(--surface);
          border-right: 1px solid var(--border);
          display: flex;
          flex-direction: column;
          overflow-y: auto;
          z-index: 1000;
        }
        .sidebar-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 18px 20px 10px;
        }
        .sidebar-title {
          margin: 0;
          font-size: 19px;
          font-weight: 800;
          color: var(--text);
        }
        .sidebar-body {
          padding: 6px 20px 20px;
          display: flex;
          flex-direction: column;
          gap: 14px;
        }

        /* 出発地・目的地ボックス */
        .endpoint-box {
          background: var(--muted);
          border-radius: 14px;
          padding: 8px 10px 8px 12px;
          display: flex;
          align-items: center;
          gap: 8px;
          border: 1px solid var(--border);
        }
        .endpoint-list {
          flex: 1;
          min-width: 0;
          display: flex;
          flex-direction: column;
        }
        .endpoint-row {
          width: 100%;
          border: none;
          background: transparent;
          text-align: left;
          padding: 8px 6px;
          display: flex;
          align-items: center;
          gap: 10px;
          cursor: pointer;
          border-radius: 9px;
          transition: background 0.15s;
        }
        .endpoint-row:hover { background: rgba(13, 138, 138, 0.06); }
        .endpoint-row.active { background: #ffffff; box-shadow: 0 0 0 1.5px var(--brand); }
        .endpoint-divider {
          height: 1px;
          background: var(--border);
          margin: 2px 6px 2px 28px;
        }
        .dot-start {
          width: 10px;
          height: 10px;
          border-radius: 50%;
          background: var(--route-active);
          flex-shrink: 0;
        }
        .dot-goal {
          width: 12px;
          height: 12px;
          border-radius: 50%;
          border: 2.5px solid var(--brand);
          background: #fff;
          flex-shrink: 0;
        }
        .endpoint-text { min-width: 0; flex: 1; }
        .endpoint-label { font-size: 11px; color: var(--sub); font-weight: 600; }
        .endpoint-value {
          font-size: 13.5px;
          font-weight: 700;
          color: var(--text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .endpoint-value.empty { color: var(--sub); font-weight: 500; }
        .swap-btn {
          width: 34px;
          height: 34px;
          border-radius: 50%;
          border: none;
          background: transparent;
          color: var(--brand);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .swap-btn:hover { background: rgba(13, 138, 138, 0.1); }

        /* 検索バー */
        .search-bar {
          display: flex;
          gap: 6px;
        }
        .text-input {
          flex: 1;
          min-width: 0;
          padding: 9px 11px;
          font-size: 13px;
          border: 1px solid var(--border);
          border-radius: 10px;
          background: var(--surface);
          color: var(--text);
          outline: none;
        }
        .text-input:focus { border-color: var(--brand); }

        /* トグルスイッチ行 */
        .toggle-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 4px 2px;
          font-size: 13.5px;
          font-weight: 600;
          color: var(--text);
        }
        .switch-btn {
          width: 44px;
          height: 24px;
          border-radius: 999px;
          border: none;
          background: #cbd5e1;
          padding: 3px;
          cursor: pointer;
          position: relative;
          transition: background 0.2s;
        }
        .switch-btn.on { background: var(--brand); }
        .switch-knob {
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #fff;
          display: block;
          transition: transform 0.2s;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
        }
        .switch-btn.on .switch-knob { transform: translateX(20px); }

        /* ボタン類 */
        .btn {
          padding: 9px 12px;
          font-size: 13px;
          font-weight: 600;
          border: 1px solid var(--border);
          border-radius: 10px;
          background: var(--surface);
          color: var(--text);
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          transition: background 0.15s, border-color 0.15s;
        }
        .btn:hover { background: var(--muted); }
        .btn:disabled { opacity: 0.6; cursor: not-allowed; }
        .btn.primary {
          background: var(--brand);
          color: #fff;
          border-color: var(--brand);
          font-weight: 700;
        }
        .btn.primary:hover { background: var(--brand-hover); }
        .btn.active-mode {
          background: var(--brand-soft);
          color: var(--brand);
          border-color: var(--brand);
        }
        .btn.danger {
          color: #b91c1c;
          border-color: #fecaca;
          background: #fff;
        }
        .btn.danger:hover { background: #fef2f2; }

        /* セクション見出し */
        .sub-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding-top: 8px;
          border-top: 1px solid var(--border);
        }
        .sub-header-title { font-size: 14px; font-weight: 800; color: var(--text); }
        .weather-chip-inline {
          font-size: 12px;
          color: var(--brand);
          font-weight: 600;
          cursor: pointer;
          background: transparent;
          border: none;
          padding: 0;
        }

        /* ルート比較カード */
        .route-card {
          width: 100%;
          text-align: left;
          border: 1.5px solid var(--border);
          background: var(--surface);
          border-radius: 14px;
          padding: 14px 16px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          gap: 8px;
          transition: border-color 0.15s, background 0.15s;
        }
        .route-card:hover { border-color: #cbd5e1; }
        .route-card.selected {
          border-color: var(--brand);
          background: var(--brand-soft);
        }
        .route-card-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 13px;
          font-weight: 700;
          color: var(--text);
        }
        .route-card-name {
          display: flex;
          align-items: center;
          gap: 7px;
        }
        .route-swatch {
          width: 14px;
          height: 3.5px;
          border-radius: 2px;
          display: inline-block;
        }
        .route-card-bottom {
          display: flex;
          align-items: baseline;
          justify-content: space-between;
          gap: 8px;
        }
        .route-time-wrap {
          display: flex;
          align-items: baseline;
          gap: 8px;
        }
        .route-min {
          font-size: 24px;
          font-weight: 800;
          color: var(--text);
          line-height: 1;
        }
        .route-unit { font-size: 13px; font-weight: 700; margin-left: 1px; }
        .route-dist { font-size: 13px; color: var(--sub); font-weight: 600; }
        .hazard-tag {
          font-size: 12px;
          font-weight: 700;
          white-space: nowrap;
        }
        .hazard-tag.warn { color: var(--hazard); }
        .hazard-tag.safe { color: var(--brand); }

        /* ステータス・アドバイス枠 */
        .info-callout {
          display: flex;
          align-items: flex-start;
          gap: 8px;
          background: var(--muted);
          color: var(--text);
          font-size: 12.5px;
          line-height: 1.5;
          padding: 11px 12px;
          border-radius: 12px;
          border: 1px solid var(--border);
        }

        /* 気象・マップパネル用 */
        .card-section {
          background: var(--muted);
          border: 1px solid var(--border);
          border-radius: 14px;
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .card-section-title {
          font-size: 12.5px;
          font-weight: 700;
          color: var(--sub);
        }
        .weather-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .weather-row input[type="number"] {
          width: 72px;
          padding: 6px 8px;
          border: 1px solid var(--border);
          border-radius: 8px;
          text-align: right;
          font-size: 14px;
          font-weight: 600;
          background: #fff;
        }
        .wind-info { font-size: 13px; color: var(--text); line-height: 1.5; }
        .legend-row {
          display: flex;
          align-items: center;
          gap: 10px;
          font-size: 12px;
          color: var(--sub);
          flex-wrap: wrap;
        }
        .legend-dot {
          width: 10px;
          height: 10px;
          border-radius: 50%;
          display: inline-block;
          margin-right: 4px;
        }

        /* 地図エリア */
        .map-stage {
          flex: 1;
          min-width: 0;
          position: relative;
        }
        #map {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
        }
        .map-filter-light .leaflet-tile-pane {
          filter: saturate(0.45) brightness(1.06) contrast(0.93);
        }

        /* 地図上の浮動コントロール */
        .map-banner {
          position: absolute;
          top: 14px;
          left: 50%;
          transform: translateX(-50%);
          z-index: 900;
          background: var(--text);
          color: #fff;
          padding: 8px 14px;
          border-radius: 999px;
          font-size: 12.5px;
          font-weight: 600;
          display: flex;
          align-items: center;
          gap: 10px;
          box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18);
          max-width: calc(100% - 28px);
        }
        .map-banner button {
          border: none;
          border-radius: 999px;
          padding: 4px 10px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
        }
        .map-top-left-toggle {
          position: absolute;
          top: 14px;
          left: 14px;
          z-index: 850;
          background: #fff;
          border: 1px solid var(--border);
          border-radius: 10px;
          padding: 8px 12px;
          font-size: 12.5px;
          font-weight: 700;
          color: var(--text);
          cursor: pointer;
          box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08);
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .map-top-right {
          position: absolute;
          top: 14px;
          right: 14px;
          z-index: 850;
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 8px;
        }
        .fab-btn {
          width: 42px;
          height: 42px;
          border-radius: 12px;
          border: 1px solid var(--border);
          background: #fff;
          color: var(--text);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08);
        }
        .fab-btn:hover { background: var(--muted); }
        .fab-btn.teal { color: var(--brand); }
        .map-weather-pill {
          background: rgba(255, 255, 255, 0.94);
          border: 1px solid var(--border);
          border-radius: 12px;
          padding: 6px 10px;
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 12px;
          font-weight: 700;
          color: var(--text);
          box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08);
        }
        .map-bottom-right {
          position: absolute;
          right: 14px;
          bottom: 26px;
          z-index: 850;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .zoom-stack {
          display: flex;
          flex-direction: column;
          border-radius: 12px;
          overflow: hidden;
          border: 1px solid var(--border);
          background: #fff;
          box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08);
        }
        .zoom-stack button {
          width: 42px;
          height: 40px;
          border: none;
          background: #fff;
          color: var(--text);
          font-size: 20px;
          font-weight: 500;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .zoom-stack button:hover { background: var(--muted); }
        .zoom-stack button + button { border-top: 1px solid var(--border); }

        /* モーダル */
        .modal-overlay {
          position: fixed;
          inset: 0;
          background: rgba(15, 23, 42, 0.45);
          z-index: 2000;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 16px;
        }
        .modal-card {
          background: #fff;
          padding: 22px;
          border-radius: 16px;
          width: 100%;
          max-width: 400px;
          display: flex;
          flex-direction: column;
          gap: 12px;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
          max-height: 90dvh;
          overflow-y: auto;
        }
        .modal-label {
          font-size: 12px;
          color: var(--sub);
          font-weight: 700;
          display: block;
          margin-bottom: 4px;
        }
        .modal-input {
          width: 100%;
          padding: 9px 10px;
          border: 1px solid var(--border);
          border-radius: 10px;
          font-family: inherit;
          font-size: 13.5px;
          color: var(--text);
        }
        .modal-input:focus { outline: none; border-color: var(--brand); }

        /* スマホ対応（ボトムシート風） */
        @media (max-width: 768px) {
          .topbar { padding: 0 12px; height: 54px; }
          .brand { font-size: 15px; }
          .nav-tab { padding: 0 8px; font-size: 12px; gap: 3px; }
          .nav-tab svg { display: none; }
          .report-cta { padding: 7px 11px; font-size: 12px; }
          .workspace { flex-direction: column-reverse; }
          .sidebar {
            width: 100%;
            max-height: 46dvh;
            border-right: none;
            border-top: 1px solid var(--border);
            border-radius: 16px 16px 0 0;
          }
          .map-bottom-right { bottom: 18px; right: 10px; }
          .map-top-right { top: 10px; right: 10px; }
        }
      `}</style>

      {/* ヘッダー */}
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2.5C12 2.5 5 10.2 5 15a7 7 0 0 0 14 0c0-4.8-7-12.5-7-12.5Z" />
              <path d="M9.5 15.5a3 3 0 0 0 3 2.5" />
            </svg>
          </span>
          <span>水ハネ回避マップ</span>
        </div>

        <nav className="nav-tabs" aria-label="メインメニュー">
          <button
            type="button"
            className={`nav-tab ${activeTab === "map" && panelOpen ? "active" : ""}`}
            onClick={() => {
              setActiveTab("map");
              setPanelOpen(true);
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3V6Z" />
              <path d="M9 3v15M15 6v15" />
            </svg>
            マップ
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === "route" && panelOpen ? "active" : ""}`}
            onClick={() => {
              setActiveTab("route");
              setPanelOpen(true);
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="6" cy="19" r="2.5" />
              <circle cx="18" cy="5" r="2.5" />
              <path d="M8.5 19H12a3 3 0 0 0 3-3V8a3 3 0 0 1 3-3" />
            </svg>
            ルート検索
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === "weather" && panelOpen ? "active" : ""}`}
            onClick={() => {
              setActiveTab("weather");
              setPanelOpen(true);
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17.5 19a4.5 4.5 0 0 0 .5-8.97A6 6 0 0 0 6.3 8.6 3.5 3.5 0 0 0 7 19h10.5Z" />
            </svg>
            気象・データ
          </button>
        </nav>

        <div className="top-actions">
          <button
            type="button"
            className="icon-btn"
            title="使い方"
            onClick={() => setShowHelp(true)}
          >
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M9.5 9a2.5 2.5 0 1 1 3.7 2.2c-.8.4-1.2 1-1.2 1.8" />
              <circle cx="12" cy="16.5" r="0.6" fill="currentColor" />
            </svg>
          </button>
          <button
            type="button"
            className="report-cta"
            onClick={() => {
              setMode("report");
              setStatus("地図上の水ハネ箇所をタップするか、「現在地から報告」を押してください。");
            }}
          >
            <span style={{ fontSize: "15px", lineHeight: 1 }}>＋</span>
            <span>水はねを報告</span>
          </button>
        </div>
      </header>

      {/* メイン 2カラム */}
      <div className="workspace">
        {panelOpen && (
          <aside className="sidebar">
            <div className="sidebar-header">
              <h1 className="sidebar-title">
                {activeTab === "route"
                  ? "ルート検索"
                  : activeTab === "map"
                  ? "マップ操作"
                  : "気象・データ"}
              </h1>
              <button
                type="button"
                className="icon-btn"
                title="パネルを閉じる"
                onClick={() => setPanelOpen(false)}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* ルート検索タブ */}
            {activeTab === "route" && (
              <div className="sidebar-body">
                <div className="endpoint-box">
                  <div className="endpoint-list">
                    <button
                      type="button"
                      className={`endpoint-row ${mode === "start" ? "active" : ""}`}
                      onClick={() => {
                        setMode("start");
                        setStatus("地図をタップして出発地を設定してください。");
                      }}
                    >
                      <span className="dot-start" />
                      <div className="endpoint-text">
                        <div className="endpoint-label">出発地</div>
                        <div className={`endpoint-value ${hasStart ? "" : "empty"}`}>
                          {hasStart ? startLabel || "地図上の地点" : "地図をタップまたは検索"}
                        </div>
                      </div>
                    </button>
                    <div className="endpoint-divider" />
                    <button
                      type="button"
                      className={`endpoint-row ${mode === "goal" ? "active" : ""}`}
                      onClick={() => {
                        setMode("goal");
                        setStatus("地図をタップして目的地を設定してください。");
                      }}
                    >
                      <span className="dot-goal" />
                      <div className="endpoint-text">
                        <div className="endpoint-label">目的地</div>
                        <div className={`endpoint-value ${hasGoal ? "" : "empty"}`}>
                          {hasGoal ? goalLabel || "地図上の地点" : "地図をタップして設定"}
                        </div>
                      </div>
                    </button>
                  </div>
                  <button
                    type="button"
                    className="swap-btn"
                    title="出発地と目的地を入れ替え"
                    onClick={handleSwapPoints}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M7 20V4m0 0-3 3m3-3 3 3" />
                      <path d="M17 4v16m0 0-3-3m3 3 3-3" />
                    </svg>
                  </button>
                </div>

                {/* キーワードで出発地検索 */}
                <div className="search-bar">
                  <input
                    className="text-input"
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && handleSearch()}
                    placeholder="出発地を駅名・地名で検索（例: 金沢駅）"
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={handleSearch}
                    disabled={searching}
                  >
                    {searching ? "検索中" : "検索"}
                  </button>
                </div>

                {/* トグル行（雨雲レーダー連動） */}
                <div className="toggle-row">
                  <span>雨雲レーダーを表示</span>
                  <button
                    type="button"
                    className={`switch-btn ${radarActive ? "on" : ""}`}
                    aria-pressed={radarActive}
                    onClick={handleToggleRadar}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>

                <button
                  type="button"
                  className="btn primary"
                  style={{ width: "100%", padding: "11px 14px", fontSize: "14px" }}
                  onClick={handleSearchRoute}
                >
                  回避ルートを検索
                </button>

                <div className="sub-header">
                  <span className="sub-header-title">徒歩ルート</span>
                  <button
                    type="button"
                    className="weather-chip-inline"
                    onClick={() => setActiveTab("weather")}
                  >
                    雨 {rain}mm/h · 風 {wind.speed ?? "-"}m/s
                  </button>
                </div>

                {results && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                    <button
                      type="button"
                      className={`route-card ${selectedRoute === "avoid" ? "selected" : ""}`}
                      onClick={() => setSelectedRoute("avoid")}
                    >
                      <div className="route-card-top">
                        <span className="route-card-name">
                          <span
                            className="route-swatch"
                            style={{
                              background:
                                selectedRoute === "avoid" ? "var(--route-active)" : "var(--route-sub)",
                            }}
                          />
                          水はねを避ける
                        </span>
                        {selectedRoute === "avoid" && (
                          <span style={{ color: "var(--brand)", fontWeight: 800 }}>✓</span>
                        )}
                      </div>
                      <div className="route-card-bottom">
                        <div className="route-time-wrap">
                          <span className="route-min">
                            {results.avoidMin}
                            <span className="route-unit">分</span>
                          </span>
                          <span className="route-dist">{results.avoidText}</span>
                        </div>
                        <span
                          className={`hazard-tag ${results.avoidCount > 0 ? "warn" : "safe"}`}
                        >
                          {results.avoidCount > 0
                            ? `水はね ${results.avoidCount}か所`
                            : "水はね 0か所"}
                        </span>
                      </div>
                    </button>

                    <button
                      type="button"
                      className={`route-card ${selectedRoute === "short" ? "selected" : ""}`}
                      onClick={() => setSelectedRoute("short")}
                    >
                      <div className="route-card-top">
                        <span className="route-card-name">
                          <span
                            className="route-swatch"
                            style={{
                              background:
                                selectedRoute === "short" ? "var(--route-active)" : "var(--route-sub)",
                            }}
                          />
                          最短ルート
                        </span>
                        {selectedRoute === "short" && (
                          <span style={{ color: "var(--brand)", fontWeight: 800 }}>✓</span>
                        )}
                      </div>
                      <div className="route-card-bottom">
                        <div className="route-time-wrap">
                          <span className="route-min">
                            {results.shortMin}
                            <span className="route-unit">分</span>
                          </span>
                          <span className="route-dist">{results.shortText}</span>
                        </div>
                        <span
                          className={`hazard-tag ${results.shortCount > 0 ? "warn" : "safe"}`}
                        >
                          {results.shortCount > 0
                            ? `水はね ${results.shortCount}か所`
                            : "水はね 0か所"}
                        </span>
                      </div>
                    </button>
                  </div>
                )}

                <div className="info-callout">
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="var(--brand)"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    style={{ flexShrink: 0, marginTop: "2px" }}
                  >
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 11v5" />
                    <circle cx="12" cy="7.5" r="0.7" fill="var(--brand)" />
                  </svg>
                  <span>{status}</span>
                </div>
              </div>
            )}

            {/* マップ操作タブ */}
            {activeTab === "map" && (
              <div className="sidebar-body">
                <div className="card-section">
                  <div className="card-section-title">地図タップの動作</div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "6px" }}>
                    <button
                      type="button"
                      className={`btn ${mode === "start" ? "active-mode" : ""}`}
                      onClick={() => {
                        setMode("start");
                        setStatus("地図をタップして出発地を設定してください。");
                      }}
                    >
                      出発地
                    </button>
                    <button
                      type="button"
                      className={`btn ${mode === "goal" ? "active-mode" : ""}`}
                      onClick={() => {
                        setMode("goal");
                        setStatus("地図をタップして目的地を設定してください。");
                      }}
                    >
                      目的地
                    </button>
                    <button
                      type="button"
                      className={`btn ${mode === "report" ? "active-mode" : ""}`}
                      onClick={() => {
                        setMode("report");
                        setStatus("地図をタップして水ハネ箇所を報告できます。既存ピンはタップで削除。");
                      }}
                    >
                      報告ピン
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={handleHere}
                  >
                    現在地から水ハネを報告
                  </button>
                </div>

                <div className="card-section">
                  <div className="card-section-title">地図の表示</div>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      className={`btn ${mapStyle === "light" ? "active-mode" : ""}`}
                      style={{ flex: 1 }}
                      onClick={() => setMapStyle("light")}
                    >
                      淡色風
                    </button>
                    <button
                      type="button"
                      className={`btn ${mapStyle === "std" ? "active-mode" : ""}`}
                      style={{ flex: 1 }}
                      onClick={() => setMapStyle("std")}
                    >
                      標準
                    </button>
                  </div>
                  <div className="legend-row">
                    <span>
                      <span className="legend-dot" style={{ background: "#2F7CF6" }} />
                      選択中ルート
                    </span>
                    <span>
                      <span className="legend-dot" style={{ background: "#8C9BA5" }} />
                      別ルート
                    </span>
                    <span>
                      <span className="legend-dot" style={{ background: "#e53935" }} />
                      水ハネ箇所
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  className="btn danger"
                  onClick={handleClearAll}
                >
                  すべての報告を消去
                </button>

                <div className="info-callout">
                  <span>{status}</span>
                </div>
              </div>
            )}

            {/* 気象・データタブ */}
            {activeTab === "weather" && (
              <div className="sidebar-body">
                <div className="card-section">
                  <div className="card-section-title">現在の降水量（表示フィルタ連動）</div>
                  <div className="weather-row">
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "13.5px" }}>
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        value={rain}
                        onChange={(e) => setRain(parseFloat(e.target.value) || 0)}
                      />
                      <span>mm/h</span>
                    </div>
                    <button type="button" className="btn primary" onClick={handleGetRain}>
                      雨量を取得
                    </button>
                  </div>
                </div>

                <div className="card-section">
                  <div className="card-section-title">風向・風速（水ハネ飛散範囲に反映）</div>
                  <div className="weather-row">
                    <div className="wind-info">
                      風速: <b>{wind.speed ?? "-"}</b> m/s
                      <br />
                      風向: <b>{wind.dirName}</b>
                    </div>
                    <svg width="56" height="56" viewBox="0 0 70 70" style={{ flexShrink: 0 }}>
                      <circle cx="35" cy="35" r="30" fill="#ffffff" stroke="#e5ebef" strokeWidth="2" />
                      <text x="35" y="14" textAnchor="middle" fill="#64748b" fontSize="10" fontWeight="700">
                        N
                      </text>
                      <g
                        style={{
                          transformOrigin: "35px 35px",
                          transform: `rotate(${arrowDeg}deg)`,
                          transition: "transform 0.3s",
                        }}
                      >
                        <path
                          d="M35 16 L44 38 L39 38 L39 54 L31 54 L31 38 L26 38 Z"
                          fill={arrowColor}
                        />
                      </g>
                    </svg>
                  </div>
                  <button type="button" className="btn" onClick={handleGetWind}>
                    風を取得
                  </button>
                </div>

                <div className="card-section">
                  <div className="toggle-row" style={{ padding: 0 }}>
                    <span>雨雲レーダー（気象庁ナウキャスト）</span>
                    <button
                      type="button"
                      className={`switch-btn ${radarActive ? "on" : ""}`}
                      aria-pressed={radarActive}
                      onClick={handleToggleRadar}
                    >
                      <span className="switch-knob" />
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  className="btn danger"
                  onClick={handleClearAll}
                >
                  すべての報告を消去
                </button>

                <div className="info-callout">
                  <span>{status}</span>
                </div>
              </div>
            )}
          </aside>
        )}

        {/* 右側マップエリア */}
        <main className={`map-stage ${mapStyle === "light" ? "map-filter-light" : ""}`}>
          <div id="map" ref={mapContainerRef} />

          {!panelOpen && (
            <button
              type="button"
              className="map-top-left-toggle"
              onClick={() => setPanelOpen(true)}
            >
              パネルを開く
            </button>
          )}

          {mode === "report" && (
            <div className="map-banner">
              <span>地図をタップして水ハネ箇所を選択</span>
              <button
                type="button"
                style={{ background: "var(--brand)", color: "#fff" }}
                onClick={handleHere}
              >
                現在地
              </button>
              <button
                type="button"
                style={{ background: "rgba(255,255,255,0.2)", color: "#fff" }}
                onClick={() => setMode("goal")}
              >
                ×
              </button>
            </div>
          )}

          <div className="map-top-right">
            <button
              type="button"
              className="fab-btn"
              title="地図スタイルを切り替え（淡色風 / 標準）"
              onClick={() => setMapStyle((s) => (s === "light" ? "std" : "light"))}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3 2 8l10 5 10-5-10-5Z" />
                <path d="m2 12 10 5 10-5" />
                <path d="m2 16 10 5 10-5" />
              </svg>
            </button>
            <div className="map-weather-pill" title="現在の風向・風速・降水量">
              <svg width="18" height="18" viewBox="0 0 70 70">
                <g style={{ transformOrigin: "35px 35px", transform: `rotate(${arrowDeg}deg)` }}>
                  <path d="M35 8 L50 42 L39 42 L39 62 L31 62 L31 42 L20 42 Z" fill={arrowColor} />
                </g>
              </svg>
              <span>
                {rain}mm/h · {wind.speed ?? "-"}m/s
              </span>
            </div>
          </div>

          <div className="map-bottom-right">
            <button
              type="button"
              className="fab-btn teal"
              title="現在地へ移動"
              onClick={handleLocateMe}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                <circle cx="12" cy="12" r="4" />
                <circle cx="12" cy="12" r="8" strokeOpacity="0.4" />
                <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
              </svg>
            </button>
            <div className="zoom-stack">
              <button
                type="button"
                aria-label="拡大"
                onClick={() => mapRef.current?.zoomIn()}
              >
                +
              </button>
              <button
                type="button"
                aria-label="縮小"
                onClick={() => mapRef.current?.zoomOut()}
              >
                −
              </button>
            </div>
          </div>
        </main>
      </div>

      {/* 使い方ヘルプモーダル */}
      {showHelp && (
        <div className="modal-overlay" onClick={() => setShowHelp(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: 0, fontSize: "17px" }}>水ハネ回避マップの使い方</h3>
            <ol style={{ margin: 0, paddingLeft: "18px", fontSize: "13px", lineHeight: 1.75, color: "var(--text)" }}>
              <li>「出発地」と「目的地」を選んで地図をタップ（出発地は駅名検索も可能）します。</li>
              <li>「回避ルートを検索」を押すと、水はねを避けるルートと最短ルートを比較できます。</li>
              <li>ルートカードをクリックすると、青実線で地図上の表示ルートを切り替えられます。</li>
              <li>右上の「＋ 水はねを報告」から、危険箇所の写真・コメント付き共有ができます。</li>
            </ol>
            <button
              type="button"
              className="btn primary"
              onClick={() => setShowHelp(false)}
            >
              閉じる
            </button>
          </div>
        </div>
      )}

      {/* 報告モーダル */}
      {modalOpen && (
        <div className="modal-overlay">
          <div className="modal-card">
            <h3 style={{ margin: 0, fontSize: "17px", color: "var(--text)" }}>水ハネを報告する</h3>

            <div>
              <label className="modal-label">発生日時</label>
              <input
                type="datetime-local"
                className="modal-input"
                value={reportTime}
                onChange={(e) => setReportTime(e.target.value)}
              />
            </div>

            <div>
              <label className="modal-label">その時の雨量 (mm/h)</label>
              <div style={{ display: "flex", gap: "8px" }}>
                <input
                  type="number"
                  min="0"
                  step="0.1"
                  className="modal-input"
                  style={{ flex: 1 }}
                  value={reportRain}
                  onChange={(e) => setReportRain(parseFloat(e.target.value) || 0)}
                />
                <button
                  type="button"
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
                  {fetchingReportRain ? "取得中..." : "現在地取得"}
                </button>
              </div>
            </div>

            <div>
              <label className="modal-label">状況・コメント（任意）</label>
              <textarea
                rows={2}
                className="modal-input"
                style={{ resize: "none" }}
                value={reportComment}
                onChange={(e) => setReportComment(e.target.value)}
                placeholder="例：車道が冠水して歩道まで水ハネあり"
              />
            </div>

            <div>
              <label className="modal-label">写真（任意）</label>
              <input
                type="file"
                accept="image/*"
                onChange={handlePhotoChange}
                style={{ width: "100%", fontSize: "12px" }}
              />
              {reportPhotoPreview && (
                <img
                  src={reportPhotoPreview}
                  alt="preview"
                  style={{
                    display: "block",
                    maxWidth: "100%",
                    maxHeight: "140px",
                    marginTop: "8px",
                    borderRadius: "10px",
                  }}
                />
              )}
            </div>

            <div style={{ display: "flex", gap: "8px", marginTop: "6px" }}>
              <button
                type="button"
                className="btn"
                style={{ flex: 1 }}
                onClick={() => {
                  setModalOpen(false);
                  setTempReportLoc(null);
                }}
              >
                キャンセル
              </button>
              <button
                type="button"
                className="btn primary"
                style={{ flex: 1 }}
                disabled={submittingReport}
                onClick={handleSubmitReport}
              >
                {submittingReport ? "送信中..." : "報告する"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
