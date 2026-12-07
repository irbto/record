import { AbsoluteFill, Easing, interpolate, OffthreadVideo, Sequence, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { sections, type Section } from "./sections";

const FPS = 30;
const INTRO = 75;
const OUTRO = 75;
const OVERLAP = 14;
const lengthOf = (s: Section) => Math.round(s.seconds * FPS);

const bg = "#0b0d12";
const accent = "#a884ff";
const font = "'JetBrains Mono', 'Cascadia Code', Consolas, monospace";

const ease = Easing.bezier(0.22, 1, 0.36, 1);

function Card({ title, sub, length }: { title: string; sub: string; length: number }) {
  const f = useCurrentFrame();
  const inn = interpolate(f, [0, 18], [0, 1], { extrapolateRight: "clamp", easing: ease });
  const out = interpolate(f, [length - 14, length], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return (
    <AbsoluteFill style={{ background: `radial-gradient(1200px 600px at 30% 20%, #241a44 0%, ${bg} 60%)`, alignItems: "center", justifyContent: "center", opacity: out, fontFamily: font }}>
      <div style={{ transform: `translateY(${(1 - inn) * 24}px)`, opacity: inn, textAlign: "center" }}>
        <div style={{ color: "#fff", fontSize: 92, fontWeight: 800, letterSpacing: -2 }}>
          <span style={{ color: accent }}>●</span> {title}
        </div>
        <div style={{ color: "#a9b1c7", fontSize: 30, marginTop: 18 }}>{sub}</div>
      </div>
    </AbsoluteFill>
  );
}

function Clip({ s }: { s: Section }) {
  const f = useCurrentFrame();
  const { width } = useVideoConfig();
  const length = lengthOf(s);
  const inn = interpolate(f, [0, OVERLAP], [0, 1], { extrapolateRight: "clamp", easing: ease });
  const out = interpolate(f, [length - OVERLAP, length], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const zoom = interpolate(f, [0, length], [1.0, 1.035]);
  const label = interpolate(f, [6, 22], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: ease });
  return (
    <AbsoluteFill style={{ background: bg, opacity: Math.min(inn, out) }}>
      <AbsoluteFill style={{ transform: `translateX(${(1 - inn) * width * 0.04}px) scale(${zoom})` }}>
        <OffthreadVideo src={staticFile(`clips/${s.clip}.mp4`)} startFrom={Math.round(s.from * FPS)} playbackRate={s.rate} muted style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      </AbsoluteFill>
      <div style={{ position: "absolute", left: 36, bottom: 34, padding: "14px 22px", borderRadius: 14, background: "rgb(12 14 20 / 0.86)", border: "1px solid rgb(168 132 255 / 0.45)", boxShadow: "0 10px 40px rgb(0 0 0 / 0.5)", fontFamily: font, opacity: label, transform: `translateY(${(1 - label) * 16}px)` }}>
        <div style={{ color: "#fff", fontSize: 30, fontWeight: 800 }}>{s.title}</div>
        <div style={{ color: "#b9c0d4", fontSize: 19, marginTop: 4 }}>{s.line}</div>
      </div>
    </AbsoluteFill>
  );
}

function Chain({ list, intro, outro }: { list: Section[]; intro: [string, string]; outro: [string, string] }) {
  let at = INTRO - OVERLAP;
  const parts = list.map((s) => {
    const from = at;
    at += lengthOf(s) - OVERLAP;
    return <Sequence key={s.clip} from={from} durationInFrames={lengthOf(s)}><Clip s={s} /></Sequence>;
  });
  return (
    <AbsoluteFill style={{ background: bg }}>
      <Sequence durationInFrames={INTRO}><Card title={intro[0]} sub={intro[1]} length={INTRO} /></Sequence>
      {parts}
      <Sequence from={at} durationInFrames={OUTRO}><Card title={outro[0]} sub={outro[1]} length={OUTRO + 30} /></Sequence>
    </AbsoluteFill>
  );
}

const total = (list: Section[]) => INTRO - OVERLAP + list.reduce((sum, s) => sum + lengthOf(s) - OVERLAP, 0) + OUTRO;

export const tourLength = total(sections);
export const Tour = () => <Chain list={sections} intro={["record", "Capture, edit and export on Windows"]} outro={["record", "github.com/irbto/record"]} />;

const teaserList = sections.filter((s) => ["3d-transform", "scenes", "audio-effect-layout"].includes(s.clip)).map((s) => ({ ...s, seconds: 3.4, rate: 1.8 }));
export const teaserLength = total(teaserList);
export const Teaser = () => <Chain list={teaserList} intro={["record", "Screen, sound and screenshots"]} outro={["record", "Native, one small executable"]} />;
