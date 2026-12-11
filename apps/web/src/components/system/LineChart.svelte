<script lang="ts">
  import type { AdminRange } from "@sendo-reader/core";
  import { formatDateTime } from "../../lib/format";
  import {
    axisMax,
    nearestTime,
    type Series,
    sampleTimes,
    valueAt,
  } from "../../lib/system/system-charts";

  /**
   * 時刻を横の軸にした折れ線（docs/decisions/system.md の 4）。依存を足さずに SVG で描く。
   *
   * - 横の軸は sendo が返した期間、縦の軸は 0 からいちばん大きい値まで（すべて 0 なら 1）
   * - 欠けたところで切った線（segments）を描き、1 点だけのまとまりは点で描く
   * - 線の上を指す（タップする、キーボードの左右）と、その時刻の、すべての線の値を出す
   * - 色は CSS のクラスで付ける（CSP で style 属性を使えないため）。2 本以上なら凡例を出す
   *
   * 線の名前は sendo から来た文字のことがある（仕組みの名前）。テキストとして出す。
   */
  let {
    label,
    series,
    range,
    format,
    integer = false,
  }: {
    /** グラフの名前（読み上げ） */
    label: string;
    /** 3 本まで（色は 3 つだけ用意する） */
    series: Series[];
    range: AdminRange;
    /** 値の書き方（数、バイト） */
    format: (value: number) => string;
    /** 値が数（整数）か。縦の目盛りを整数にする（待っている数に 0.5 を出さない） */
    integer?: boolean;
  } = $props();

  const HEIGHT = 140;
  const PAD = { top: 8, right: 8, bottom: 22, left: 64 };

  let width = $state(0);
  /** 指している標本の時刻 */
  let active = $state<number | null>(null);
  /** 吹き出しの幅（カードの外にはみ出さない向きを選ぶ） */
  let tooltipWidth = $state(0);

  // 線が替わったら（期間を変えた、読み直した）、前の線の時刻を指したままにしない
  $effect(() => {
    void series;
    active = null;
  });

  const plotWidth = $derived(Math.max(0, width - PAD.left - PAD.right));
  const plotHeight = HEIGHT - PAD.top - PAD.bottom;
  const max = $derived(integer ? Math.max(1, Math.ceil(axisMax(series))) : axisMax(series));
  const span = $derived(Math.max(1, range.until - range.since));
  const times = $derived(sampleTimes(series));

  function x(t: number): number {
    return PAD.left + ((t - range.since) / span) * plotWidth;
  }

  function y(v: number): number {
    return PAD.top + plotHeight - (v / max) * plotHeight;
  }

  function path(points: readonly { t: number; v: number }[]): string {
    return points
      .map(
        (point, index) =>
          `${index === 0 ? "M" : "L"}${x(point.t).toFixed(1)},${y(point.v).toFixed(1)}`,
      )
      .join("");
  }

  /** 1 日半より長い期間は日付、短い期間は時刻を軸に出す */
  const tickFormat = $derived(
    new Intl.DateTimeFormat(
      "ja",
      span > 36 * 3_600_000
        ? { month: "numeric", day: "numeric" }
        : { hour: "2-digit", minute: "2-digit" },
    ),
  );
  const xTicks = $derived([range.since, range.since + span / 2, range.until]);
  const yTicks = $derived(
    integer ? [...new Set([0, Math.round(max / 2), max])] : [0, max / 2, max],
  );

  /** 指した位置に近い標本の時刻を指す。描く範囲の外（目盛りの文字の上など）は、端に寄せる */
  function pointAt(event: PointerEvent, target: Element) {
    if (times.length === 0) return;
    const box = target.getBoundingClientRect();
    const offset = Math.min(Math.max(event.clientX - box.left - PAD.left, 0), plotWidth);
    active = nearestTime(series, range.since + (offset / Math.max(1, plotWidth)) * span);
  }

  function onKeydown(event: KeyboardEvent) {
    if (times.length === 0) return;
    const index = active === null ? times.length : times.indexOf(active);
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = Math.max(0, index - 1);
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = Math.min(times.length - 1, index + 1);
        break;
      case "PageDown":
        next = Math.max(0, index - 10);
        break;
      case "PageUp":
        next = Math.min(times.length - 1, index + 10);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = times.length - 1;
        break;
      case "Escape":
        active = null;
        return;
      default:
        return;
    }
    event.preventDefault();
    active = times[next] ?? null;
  }

  /** 読み上げる、指している時刻とすべての線の値（指していなければ、いちばん新しい標本） */
  const valueText = $derived.by(() => {
    const t = active ?? times.at(-1);
    if (t === undefined) return "標本はありません";
    const values = series.map((line) => {
      const value = valueAt(line, t);
      return `${line.name} ${value === null ? "—" : format(value)}`;
    });
    return `${formatDateTime(t)}：${values.join("、")}`;
  });

  /** 吹き出しを、指した位置の右に出す。右に収まらず、左に収まるなら左に（カードの外にはみ出さない） */
  const tooltipLeft = $derived(active === null ? 0 : x(active));
  const GAP = 12;
  const flip = $derived(
    tooltipLeft + GAP + tooltipWidth > width && tooltipLeft - GAP - tooltipWidth >= 0,
  );
  /** 右にも左にも収まらない（狭い画面）なら、カードの左端にそろえる */
  const squeezed = $derived(
    tooltipLeft + GAP + tooltipWidth > width && tooltipLeft - GAP - tooltipWidth < 0,
  );

  /**
   * マウスとペンは、指している間だけ出す。タッチは、離したあとも出したままにし（タッチには、離すと必ず
   * pointerleave が来る）、ほかの場所を押して外れたら（blur）消す。縦に動かしてスクロールしたときは
   * pointerup が来ないので、出さない
   */
  function onPointerMove(event: PointerEvent) {
    if (event.pointerType !== "touch") pointAt(event, event.currentTarget as Element);
  }

  function onPointerUp(event: PointerEvent) {
    if (event.pointerType === "touch") pointAt(event, event.currentTarget as Element);
  }

  function onPointerLeave(event: PointerEvent) {
    if (event.pointerType !== "touch") active = null;
  }
</script>

<div class="chart" bind:clientWidth={width}>
  {#if series.length > 1}
    <ul class="legend">
      {#each series as line, index (index)}
        <li><span class={`key s${index + 1}`}></span>{line.name}</li>
      {/each}
    </ul>
  {/if}
  <!--
    指す（ポインター、タップ）と、キーボードの左右で、指す標本の時刻を動かす。読み上げでは、指している時刻と
    すべての線の値を読む。SVG は見た目だけにする
  -->
  <div
    class="plot"
    role="slider"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={Math.max(0, times.length - 1)}
    aria-valuenow={active === null ? Math.max(0, times.length - 1) : times.indexOf(active)}
    aria-valuetext={valueText}
    tabindex={times.length > 0 ? 0 : -1}
    onkeydown={onKeydown}
    onblur={() => (active = null)}
    onpointermove={onPointerMove}
    onpointerup={onPointerUp}
    onpointerleave={onPointerLeave}
  >
    <svg aria-hidden="true" width={Math.max(0, width)} height={HEIGHT}>
      {#each yTicks as tick, index (index)}
        <line class="grid" x1={PAD.left} x2={PAD.left + plotWidth} y1={y(tick)} y2={y(tick)} />
        <text
          class="tick"
          x={PAD.left - 6}
          y={y(tick)}
          text-anchor="end"
          dominant-baseline="middle"
        >
          {format(tick)}
        </text>
      {/each}
      {#each xTicks as tick, index (index)}
        <text
          class="tick time-tick"
          x={x(tick)}
          y={HEIGHT - 6}
          text-anchor={index === 0 ? "start" : index === xTicks.length - 1 ? "end" : "middle"}
        >
          {tickFormat.format(tick)}
        </text>
      {/each}
      {#each series as line, index (index)}
        {#each line.segments as segment, part (part)}
          {#if segment.length === 1}
            <circle
              class={`dot s${index + 1}`}
              cx={x(segment[0]?.t ?? 0)}
              cy={y(segment[0]?.v ?? 0)}
              r="4"
            />
          {:else}
            <path class={`line s${index + 1}`} d={path(segment)} />
          {/if}
        {/each}
      {/each}
      {#if active !== null}
        <line
          class="crosshair"
          x1={x(active)}
          x2={x(active)}
          y1={PAD.top}
          y2={PAD.top + plotHeight}
        />
        {#each series as line, index (index)}
          {@const value = valueAt(line, active)}
          {#if value !== null}
            <circle class={`dot s${index + 1}`} cx={x(active)} cy={y(value)} r="4" />
          {/if}
        {/each}
      {/if}
    </svg>
    {#if active !== null}
      <!-- 読み上げは slider の値（aria-valuetext）で読むので、吹き出しは見た目だけ -->
      <div
        class="tooltip"
        class:flip
        class:squeezed
        style:left={squeezed ? "0px" : `${tooltipLeft}px`}
        aria-hidden="true"
        bind:clientWidth={tooltipWidth}
      >
        <p class="time">{formatDateTime(active)}</p>
        {#each series as line, index (index)}
          {@const value = valueAt(line, active)}
          <p class="row">
            <span class={`key s${index + 1}`}></span>
            <strong>{value === null ? "—" : format(value)}</strong>
            <span class="name">{line.name}</span>
          </p>
        {/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .chart {
    display: grid;
    gap: 0.375rem;
    min-width: 0;
  }

  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.875rem;
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--muted);
    font-size: 0.75rem;
  }

  .legend li {
    display: flex;
    align-items: center;
    gap: 0.375rem;
  }

  .key {
    display: inline-block;
    width: 0.875rem;
    height: 2px;
    border-radius: 1px;
    background: var(--series-1);
  }

  .key.s2 {
    background: var(--series-2);
  }

  .key.s3 {
    background: var(--series-3);
  }

  .plot {
    position: relative;
    cursor: crosshair;
    touch-action: pan-y;
  }

  svg {
    display: block;
    overflow: visible;
  }

  .plot:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: var(--radius-small);
  }

  .grid {
    stroke: var(--border);
    stroke-width: 1;
  }

  .tick {
    fill: var(--muted);
    font-size: 0.6875rem;
    font-variant-numeric: tabular-nums;
  }

  .line {
    fill: none;
    stroke-width: 2;
    stroke-linejoin: round;
    stroke-linecap: round;
  }

  .line.s1 {
    stroke: var(--series-1);
  }

  .line.s2 {
    stroke: var(--series-2);
  }

  .line.s3 {
    stroke: var(--series-3);
  }

  .dot {
    stroke: var(--background);
    stroke-width: 2;
  }

  .dot.s1 {
    fill: var(--series-1);
  }

  .dot.s2 {
    fill: var(--series-2);
  }

  .dot.s3 {
    fill: var(--series-3);
  }

  .crosshair {
    stroke: var(--border-strong);
    stroke-width: 1;
  }

  .tooltip {
    position: absolute;
    top: 0;
    z-index: 1;
    transform: translateX(0.75rem);
    padding: 0.375rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
    background: var(--raised);
    box-shadow: var(--shadow);
    font-size: 0.75rem;
    white-space: nowrap;
    pointer-events: none;
  }

  .tooltip.flip {
    transform: translateX(calc(-100% - 0.75rem));
  }

  .tooltip.squeezed {
    top: auto;
    bottom: calc(100% + 0.25rem);
    transform: none;
  }

  .tooltip p {
    margin: 0;
  }

  .time {
    color: var(--muted);
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.375rem;
  }

  .row strong {
    font-variant-numeric: tabular-nums;
  }

  .name {
    color: var(--muted);
  }
</style>
