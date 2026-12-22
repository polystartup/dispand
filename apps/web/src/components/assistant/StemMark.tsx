import { useId } from "react";

export type StemState = "static" | "idle" | "listening" | "thinking" | "working" | "done";

const edge = "M31.51 201.31 51.69 125.93 196.39 9.5Z";
const side = "M196.39 9.5 224.49 149.63 199.14 161.45Z";
const base = "M199.14 161.45 224.49 149.63 137.71 246.5 88.3 238.68Z";

/** Glide at −25°. Only the lower facets change with the theme. Each copy has its own
 * gradient IDs so removing one message leaves the others intact. */
export function StemMark({ state = "static", size = 20 }: { state?: StemState; size?: number }) {
  const id = useId();
  const small = size <= 24;
  return (
    <svg aria-hidden data-stem={state} width={size} height={size} viewBox={small ? "5.18 5.18 245.64 245.64" : "0 0 256 256"}>
      <defs>
        <linearGradient id={id + "-edge"} gradientUnits="userSpaceOnUse" x1="85.55" y1="30.3" x2="177.5" y2="62.86">
          <stop stopColor="#f6b6b3" />
          <stop offset=".33" stopColor="#fff5cc" />
          <stop offset=".67" stopColor="#9fe8ea" />
          <stop offset="1" stopColor="#8999ff" />
        </linearGradient>
        <linearGradient id={id + "-side"} gradientUnits="userSpaceOnUse" x1="51.69" y1="91.37" x2="118.57" y2="209.56">
          <stop stopColor="#9fe9ff" />
          <stop offset=".5" stopColor="#768ff7" />
          <stop offset="1" stopColor="#7152b8" />
        </linearGradient>
        <linearGradient id={id + "-base"} gradientUnits="userSpaceOnUse" x1="-3" y1="4.71" x2="-82.67" y2="129.76">
          <stop stopColor="light-dark(#8c6fe1, #ad99ff)" />
          <stop offset=".5" stopColor="light-dark(#583b9b, #8667d8)" />
          <stop offset="1" stopColor="light-dark(#2a215f, #50378f)" />
        </linearGradient>
        <linearGradient id={id + "-face"} gradientUnits="userSpaceOnUse" x1="61" y1="95.75" x2="133.65" y2="209.79">
          <stop stopColor="#433f62" />
          <stop offset=".5" stopColor="#242741" />
          <stop offset="1" stopColor="#101421" />
        </linearGradient>
      </defs>
      <g className="stem-body">
        <path d="M137.71 246.5 88.3 238.68 31.51 201.31 51.69 125.93 196.39 9.5 224.49 149.63Z" fill="#1c1e28" />
        <path d={edge} fill={"url(#" + id + "-edge)"} />
        <path d={side} fill={"url(#" + id + "-side)"} />
        <path d={base} fill={"url(#" + id + "-base)"} />
        <path d="M31.51 201.31 196.39 9.5 199.14 161.45 88.3 238.68Z" fill={"url(#" + id + "-face)"} />
        <path
          d={small ? "M88.3 238.68 31.51 201.31 39.75 197.47 91.72 231.66Z" : "M88.3 238.68 31.51 201.31 33.06 200.59 88.95 237.36Z"}
          fill="light-dark(transparent, #b2b9ff)"
          opacity=".79"
        />
        {!small && (
          <path
            d="M31.51 201.31 196.39 9.5 107.82 114.03ZM196.39 9.5 199.14 161.45 196.14 81.09ZM199.14 161.45 88.3 238.68 147.73 196.08Z"
            fill="#fff"
            opacity=".33"
          />
        )}
        <g className="stem-eyes" fill="#fbfbfd">
          <rect x={small ? 86.48 : 88.94} y={small ? 137.84 : 141.03} width={small ? 30.1 : 25.17} height={small ? 49.96 : 43.59} rx={small ? 15.05 : 12.585} />
          <rect
            x={small ? 140.5 : 142.95}
            y={small ? 124.34 : 127.52}
            width={small ? 30.1 : 25.17}
            height={small ? 49.96 : 43.59}
            rx={small ? 15.05 : 12.585}
          />
        </g>
        {(state === "thinking" || state === "working") && (
          <g clipPath={"url(#" + id + "-cut)"}>
            <clipPath id={id + "-cut"}>
              <path d={edge + side + base} />
            </clipPath>
            <radialGradient id={id + "-light"}>
              <stop stopColor="#fff" />
              <stop offset=".34" stopColor="#e9faff" stopOpacity=".73" />
              <stop offset="1" stopColor="#d7bbff" stopOpacity="0" />
            </radialGradient>
            <circle className="stem-glint" r="68" fill={"url(#" + id + "-light)"} />
          </g>
        )}
      </g>
    </svg>
  );
}
