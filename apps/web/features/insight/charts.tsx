// Small SVG bar charts for the my-channel CTR and 30-second retention (AC13). No chart library is needed for one
// series of percentages.
export interface BarDatum {
  key: string;
  label: string;
  /** 0..1 */
  value: number;
}

export function PercentBarChart({ title, data, baseline, testId }: { title: string; data: readonly BarDatum[]; baseline: number | null; testId: string }) {
  const width = 560;
  const height = 180;
  const pad = { top: 16, right: 8, bottom: 28, left: 36 };
  const max = Math.max(baseline ?? 0, ...data.map((d) => d.value), 0.01);
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const band = data.length === 0 ? innerW : innerW / data.length;
  const y = (v: number) => pad.top + innerH - (v / max) * innerH;

  return (
    <figure className="panel" data-testid={testId} style={{ margin: 0 }}>
      <figcaption>
        <strong>{title}</strong>
      </figcaption>
      {data.length === 0 ? (
        <p className="muted">값이 있는 영상이 없습니다.</p>
      ) : (
        <svg width="100%" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
          <line x1={pad.left} x2={width - pad.right} y1={y(0)} y2={y(0)} stroke="var(--border-strong)" />
          <text x={4} y={y(max) + 4} fontSize="10">
            {(max * 100).toFixed(0)}%
          </text>
          {data.map((d, i) => {
            const x = pad.left + i * band + band * 0.15;
            return (
              <g key={d.key} data-testid="bar" data-value={d.value}>
                <rect x={x} y={y(d.value)} width={band * 0.7} height={y(0) - y(d.value)} fill="var(--accent)">
                  <title>{`${d.label}: ${(d.value * 100).toFixed(1)}%`}</title>
                </rect>
                <text x={x + band * 0.35} y={y(d.value) - 3} fontSize="10" textAnchor="middle">
                  {(d.value * 100).toFixed(1)}
                </text>
                <text x={x + band * 0.35} y={height - 10} fontSize="10" textAnchor="middle">
                  {d.label.length > 10 ? `${d.label.slice(0, 10)}…` : d.label}
                </text>
              </g>
            );
          })}
          {baseline !== null && (
            <line x1={pad.left} x2={width - pad.right} y1={y(baseline)} y2={y(baseline)} stroke="var(--red)" strokeDasharray="4 3" data-testid="baseline" data-value={baseline} />
          )}
        </svg>
      )}
    </figure>
  );
}
