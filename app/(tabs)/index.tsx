import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import {
  DashPathEffect,
  LinearGradient,
  Line as SkiaLine,
  vec,
} from "@shopify/react-native-skia";
import { CartesianChart } from "victory-native";

import { useQuitoMqtt } from "@/hooks/useQuitoMqtt";

type RangeKey = "current" | "1h";

const TOPIC_TEMP = "AMG/ESP/Server/temp";
const MAX_POINTS = 2000; // buffer realtime
const LINE_COLOR = "#22c55e";
const NEON = "#c8ff2f";
const BG = "#111318";
const CARD = "#1a1d23";
const GRID = "#2a2f3a";
const AXIS = "#8a93a5";
const TXT = "#e7e9ee";

// 🔧 Node-RED base URL (ubah sesuai server kamu)
const BASE_URL = "http://172.17.173.164:1880";

type RawPoint = { t: number; v: number };
type Row = { x: number; y: number; label: string };

function fmtTime(ms: number) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

// format "YYYY-MM-DD HH:mm:ss" (biar gampang buat Node-RED)
function fmtToParamLocal(now: Date) {
  const yyyy = now.getFullYear();
  const MM = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${yyyy}-${MM}-${dd} ${hh}:${mm}:${ss}`;
}

function parseNumber(text: string): number | null {
  const s = String(text ?? "").trim();
  if (!s) return null;

  if (s.startsWith("{") && s.endsWith("}")) {
    try {
      const obj = JSON.parse(s);
      const v = obj?.value ?? obj?.temp ?? obj?.temperature;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    } catch {}
  }

  const n = Number(s.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function RangeTabs({
  value,
  onChange,
}: {
  value: RangeKey;
  onChange: (r: RangeKey) => void;
}) {
  const items: RangeKey[] = ["current", "1h"];
  return (
    <View style={styles.tabsRow}>
      {items.map((k) => {
        const active = value === k;
        return (
          <Pressable
            key={k}
            onPress={() => onChange(k)}
            style={[styles.tab, active && styles.tabActive]}
          >
            <Text style={[styles.tabText, active && styles.tabTextActive]}>
              {k}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function niceTicks(min: number, max: number, count = 6) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) return [min];

  const span = max - min;
  const roughStep = span / (count - 1);

  const pow10 = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const frac = roughStep / pow10;

  let niceFrac = 1;
  if (frac <= 1) niceFrac = 1;
  else if (frac <= 2) niceFrac = 2;
  else if (frac <= 5) niceFrac = 5;
  else niceFrac = 10;

  const step = niceFrac * pow10;

  const niceMin = Math.floor(min / step) * step;
  const niceMax = Math.ceil(max / step) * step;

  const ticks: number[] = [];
  for (let v = niceMin; v <= niceMax + step / 2; v += step) {
    ticks.push(Number(v.toFixed(6)));
  }
  return ticks;
}

const X_STEP_MS_1H = 15 * 60 * 1000; // label bawah tiap 15 menit
function buildXTicksFixedWindow(
  endMs: number,
  windowMs: number,
  stepMs: number,
) {
  const startMs = endMs - windowMs;
  const ticks: number[] = [];
  let t = Math.floor(startMs / stepMs) * stepMs;

  while (t <= endMs) {
    if (t >= startMs) ticks.push(t);
    t += stepMs;
  }
  // pastikan start & end ada
  ticks.unshift(startMs);
  if (ticks[ticks.length - 1] !== endMs) ticks.push(endMs);

  return Array.from(new Set(ticks)).sort((a, b) => a - b);
}
function floorToStep(t: number, step: number) {
  return Math.floor(t / step) * step;
}

function filterTicksByMinPx(
  ticks: number[],
  toX: (t: number) => number,
  minPx: number,
) {
  const out: number[] = [];
  let lastX = -Infinity;

  for (const t of ticks) {
    const x = toX(t);
    if (x - lastX >= minPx) {
      out.push(t);
      lastX = x;
    }
  }
  return out;
}

export default function HomeScreen() {
  const [range, setRange] = useState<RangeKey>("current");

  // realtime buffer
  const [raw, setRaw] = useState<RawPoint[]>([]);
  const lastPayloadRef = useRef<string | null>(null);

  // historical 1h dari DB
  const [hist, setHist] = useState<RawPoint[]>([]);
  const [loadingHist, setLoadingHist] = useState(false);
  const [histError, setHistError] = useState<string | null>(null);

  const [chartW, setChartW] = useState(0);

  const { connected, messages } = useQuitoMqtt({
    uri: "tcp://172.22.173.10:1883",
    topics: [TOPIC_TEMP],
    username: "admin",
    password: "admin",
  });

  // ✅ CURRENT: ambil realtime dari MQTT
  useEffect(() => {
    if (range !== "current") return;

    const payload = messages[TOPIC_TEMP];
    if (!payload) return;

    if (lastPayloadRef.current === payload) return;
    lastPayloadRef.current = payload;

    const v = parseNumber(payload);
    if (v == null) return;

    const t = Date.now();

    setRaw((prev) => {
      const next = [...prev, { t, v }];
      if (next.length > MAX_POINTS) next.splice(0, next.length - MAX_POINTS);
      return next;
    });
  }, [messages, range]);

  // ✅ 1H: fetch dari DB via Node-RED saat pindah mode
  async function fetchHistorical1h() {
    setLoadingHist(true);
    setHistError(null);

    try {
      const toStr = fmtToParamLocal(new Date());
      const url =
        `${BASE_URL}/history` +
        `?topic=${encodeURIComponent(TOPIC_TEMP)}` +
        `&to=${encodeURIComponent(toStr)}`;

      const res = await fetch(url);
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`HTTP ${res.status} ${text}`);
      }

      const arr: Array<{ ts: string; value: number }> = await res.json();
      const points: RawPoint[] = (arr || [])
        .map((p) => ({
          t: new Date(p.ts).getTime(),
          v: Number(p.value),
        }))
        .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
        .sort((a, b) => a.t - b.t);

      // limit 100 titik kalau mau (sesuai permintaan sebelumnya)
      const limited =
        points.length > 100 ? points.slice(points.length - 100) : points;

      setHist(limited.length ? limited : [{ t: Date.now(), v: 0 }]);
    } catch (e: any) {
      setHistError(String(e?.message ?? e));
      setHist([{ t: Date.now(), v: 0 }]);
    } finally {
      setLoadingHist(false);
    }
  }

  useEffect(() => {
    if (range === "1h") {
      fetchHistorical1h();
    }
  }, [range]);

  // pilih data sesuai range
  const activePoints = range === "current" ? raw : hist;

  const data: Row[] = useMemo(() => {
    const arr = activePoints.length ? activePoints : [{ t: Date.now(), v: 0 }];
    return arr.map((p) => ({ x: p.t, y: p.v, label: fmtTime(p.t) }));
  }, [activePoints]);

  // label waktu bawah untuk 1h (current juga bisa pakai sama)
  const xTicks = useMemo(() => {
    const end = Date.now();
    const windowMs = 60 * 60 * 1000; // 1h
    const ticks = buildXTicksFixedWindow(end, windowMs, X_STEP_MS_1H);

    // kalau kebanyakan, nanti kita rapikan di langkah B (min spacing)
    return ticks;
  }, [range]); // cuma perlu update saat range berubah

  // Y domain dinamis (tetap bisa kamu kunci 0..100 kalau mau)
  const yStats = useMemo(() => {
    const ys = data.map((d) => d.y);
    const min = Math.min(...ys);
    const max = Math.max(...ys);
    const pad = Math.max(0.5, (max - min) * 0.1);
    const domain: [number, number] = [min - pad, max + pad];
    const ticks = niceTicks(domain[0], domain[1], 6);
    return { domain, ticks };
  }, [data]);

  const latest = activePoints[activePoints.length - 1];
  const latestText = latest ? `${latest.v.toFixed(1)}°C` : "-";

  return (
    <View style={styles.screen}>
      <View style={styles.card}>
        <Text style={styles.statusText}>
          Mode: <Text style={{ color: NEON, fontWeight: "800" }}>{range}</Text>{" "}
          • MQTT: {connected ? "Connected" : "Disconnected"} • Latest:{" "}
          <Text style={{ color: LINE_COLOR, fontWeight: "800" }}>
            {latestText}
          </Text>
        </Text>

        {range === "1h" && (
          <Text style={styles.subText}>
            {loadingHist
              ? "Loading historical…"
              : histError
                ? `Historical error: ${histError}`
                : "Historical loaded"}
          </Text>
        )}

        <View
          style={{ height: 320, position: "relative" }}
          onLayout={(e) => setChartW(e.nativeEvent.layout.width)}
        >
          {/* Y labels overlay */}
          {yStats.ticks.map((val, i) => {
            const y =
              16 +
              (1 -
                (val - yStats.domain[0]) /
                  (yStats.domain[1] - yStats.domain[0])) *
                (260 - 16 - 18);

            return (
              <Text key={`yl-${i}`} style={[styles.yTickLabel, { top: y - 8 }]}>
                {Number.isFinite(val) ? `${Math.round(val)}` : ""}
              </Text>
            );
          })}

          <CartesianChart
            data={data}
            xKey="x"
            yKeys={["y"]}
            domain={{ y: yStats.domain }}
            domainPadding={{ left: 16, right: 16, top: 16, bottom: 18 }}
            axisOptions={{
              tickCount: 5,
              formatXLabel: () => "",
              formatYLabel: () => "",
              labelColor: AXIS,
              lineColor: GRID,
            }}
          >
            {({ points, chartBounds }) => {
              const rawPts = points.y;
              if (!rawPts) return null;

              const pts = rawPts
                .map((pt) =>
                  typeof pt?.x === "number" && typeof pt?.y === "number"
                    ? { x: pt.x, y: pt.y }
                    : null,
                )
                .filter(Boolean) as { x: number; y: number }[];

              if (pts.length < 2) return null;

              return (
                <>
                  {/* grid dashed */}
                  {yStats.ticks.map((val, i) => {
                    const y =
                      chartBounds.bottom -
                      ((val - yStats.domain[0]) /
                        (yStats.domain[1] - yStats.domain[0])) *
                        (chartBounds.bottom - chartBounds.top);

                    return (
                      <SkiaLine
                        key={`g-${i}`}
                        p1={{ x: chartBounds.left, y }}
                        p2={{ x: chartBounds.right, y }}
                        color={GRID}
                        strokeWidth={1}
                        opacity={0.6}
                      >
                        <DashPathEffect intervals={[6, 6]} />
                      </SkiaLine>
                    );
                  })}

                  {/* main line */}
                  {pts.slice(0, -1).map((p, i) => {
                    const n = pts[i + 1];
                    return (
                      <SkiaLine key={`l-${i}`} p1={p} p2={n} strokeWidth={1.8}>
                        <LinearGradient
                          start={vec(chartBounds.left, chartBounds.top)}
                          end={vec(chartBounds.right, chartBounds.bottom)}
                          colors={[LINE_COLOR, "#3b82f6"]}
                        />
                      </SkiaLine>
                    );
                  })}
                </>
              );
            }}
          </CartesianChart>

          {/* X labels bawah */}
          {chartW > 0 &&
            xTicks.length >= 2 &&
            (() => {
              // pakai window fixed (start/end) yang sama dengan xTicks
              const end = Date.now();
              const start = end - 60 * 60 * 1000;

              const leftPad = 50;
              const rightPad = 12;
              const plotW = chartW - leftPad - rightPad;
              const span = Math.max(1, end - start);

              const toX = (t: number) => leftPad + ((t - start) / span) * plotW;

              // minimal jarak 60px antar label (silakan tweak 50–80)
              const ticksOk = filterTicksByMinPx(xTicks, toX, 60);

              return ticksOk.map((t, idx) => {
                const x = toX(t);
                return (
                  <Text
                    key={`xt-${idx}`}
                    style={[styles.xTickLabel, { left: Math.max(0, x - 18) }]} // -18 biar agak center
                  >
                    {fmtTime(t)}
                  </Text>
                );
              });
            })()}
        </View>

        {/* Tabs: current / 1h */}
        <View style={styles.bottomRow}>
          <RangeTabs value={range} onChange={setRange} />
          {range === "1h" && (
            <Pressable onPress={fetchHistorical1h} style={styles.refreshBtn}>
              <Text style={styles.refreshText}>Refresh</Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: BG, padding: 12, paddingTop: 18 },
  card: {
    backgroundColor: CARD,
    borderRadius: 14,
    padding: 12,
    marginTop: 40,
  },

  statusText: {
    color: TXT,
    opacity: 0.85,
    marginBottom: 6,
    textAlign: "center",
  },
  subText: {
    color: AXIS,
    marginBottom: 10,
    textAlign: "center",
    fontSize: 12,
  },

  bottomRow: {
    marginTop: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },

  tabsRow: { flexDirection: "row", gap: 10, alignItems: "center" },
  tab: { paddingHorizontal: 10, paddingVertical: 7, borderRadius: 10 },
  tabActive: { backgroundColor: NEON },
  tabText: { color: "#9aa3b2", fontSize: 16, fontWeight: "700" },
  tabTextActive: { color: "#0b1220" },

  refreshBtn: {
    marginLeft: "auto",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: NEON,
  },
  refreshText: { color: NEON, fontWeight: "800" },

  yTickLabel: {
    position: "absolute",
    left: 6,
    zIndex: 10,
    fontSize: 11,
    color: AXIS,
  },
  xTickLabel: {
    position: "absolute",
    bottom: -1,
    fontSize: 12,
    color: AXIS,
  },
});
