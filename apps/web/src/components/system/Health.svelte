<script lang="ts">
  import type { AdminCurrentHealth } from "@sendo-reader/core";
  import { formatDateTime, fromNow } from "../../lib/format";
  import { formatWorst, metricLabel } from "../../lib/system/health-events";
  import {
    healthConclusion,
    healthDescriptions,
    healthDestination,
    healthStateBadge,
    healthTargets,
    showJudgedAt,
  } from "../../lib/system/health-summary";
  import Icon from "../Icon.svelte";

  /**
   * 健全性の指標ごとの今の判定（docs/decisions/system.md の 8）。sendo が今の状態の応答に入れて返したものを、
   * sendo の順のまま出す。全体の結論は、指標の状態を数えて書くだけで、判定し直さない。区画のある指標は、押すと
   * その区画まで画面を送り、焦点を移す（URL は変えない）。結論・対象・移り先の書き方は lib/system/health-summary.ts
   */
  let {
    health,
    collectedAt,
    onMove,
  }: {
    health: AdminCurrentHealth[];
    /** 今の状態を集めた時刻。判定した時刻がこれと違う指標だけ、時刻を出す */
    collectedAt: number;
    /** 押したときに、移り先の要素の id を渡す */
    onMove: (id: string) => void;
  } = $props();

  const conclusion = $derived(healthConclusion(health));
  const descriptions = $derived(healthDescriptions(health));
</script>

<!--
  どのカードも同じ 3 行にする（決定の 8）。1 行目は呼び名、2 行目は状態のバッジ（左）と今の値（右）、3 行目は補足
  （対象と判定した時刻）。どの行も 1 行で「…」で切る。切るのは見た目だけ（CSS）で、読み上げでは全文を読み、
  全文はいつも title で出す。補足がなくても行の高さは取る（中身も title も付けない）
-->
{#snippet card(item: AdminCurrentHealth)}
  {@const badge = healthStateBadge(item.state)}
  {@const label = metricLabel(item.metric)}
  {@const value = formatWorst(item.value, item.unit)}
  {@const targets = healthTargets(item.targets)}
  {@const judged = showJudgedAt(item.judgedAt, collectedAt) ? item.judgedAt : null}
  {@const detail = [targets, judged === null ? null : `Judged ${fromNow(judged)}`]
    .filter((part) => part !== null)
    .join(" · ")}
  <span class="name" title={label}>{label}</span>
  <span class="state">
    <span class="badge {badge.tone}" title={badge.label}>{badge.label}</span>
    <span class="value" title={value}>{value}</span>
  </span>
  <span
    class="detail"
    title={detail === "" ? undefined : detail}
    aria-hidden={detail === "" ? "true" : undefined}
  >
    {#if targets !== null}
      {targets}
    {/if}
    {#if targets !== null && judged !== null}
      {" · "}
    {/if}
    {#if judged !== null}
      Judged
      <time datetime={new Date(judged).toISOString()} title={formatDateTime(judged)}
        >{fromNow(judged)}</time
      >
    {/if}
  </span>
{/snippet}

<section aria-labelledby="system-health">
  <h2 id="system-health">Health</h2>
  <!-- 15 秒ごとの読み直しで読み上げないよう、ライブリージョンにしない -->
  <p class="conclusion {conclusion.tone}">{conclusion.text}</p>
  <ul class="metrics">
    {#each health as item, index (index)}
      {@const destination = healthDestination(item.metric)}
      <li>
        {#if destination !== null}
          <button type="button" class="metric" onclick={() => onMove(destination)}>
            {@render card(item)}
            <span class="arrow"><Icon name="chevronRight" /></span>
          </button>
        {:else}
          <div class="metric">{@render card(item)}</div>
        {/if}
      </li>
    {/each}
  </ul>
  <!--
    sendo の説明の文（決定の 8）。外から来た文字として、文字のまま出し、切らずに折り返す。15 秒ごとの読み直しで
    読み上げないよう、ライブリージョンにしない
  -->
  {#if descriptions.length > 0}
    <ul class="descriptions">
      {#each descriptions as item, index (index)}
        <li>
          <span class="heading">{item.heading}</span>
          <span class="text">{item.text}</span>
        </li>
      {/each}
    </ul>
  {/if}
  <p class="note">
    健全性の指標ごとの今の判定です。sendo
    が今の状態を集めたときに決めます（外のサービスは最後の標本、標本の止まりは見張りの最後の判定）。Unknown
    は、値が足りないか、sendo
    を起動し直した直後で決めなかったことで、問題には数えません。押すと、詳しい区画へ移ります。sendo
    が説明を返した指標には、何が起きていて何に響くかを、sendo の言葉で下に添えます。
  </p>
</section>

<style>
  section {
    display: grid;
    gap: 0.5rem;
  }

  h2 {
    margin: 0;
    font-size: 1rem;
  }

  .conclusion {
    margin: 0;
    font-size: 1.125rem;
    font-weight: 600;
  }

  .conclusion.success {
    color: var(--success);
  }

  .conclusion.warning {
    color: var(--warning);
  }

  .conclusion.danger {
    color: var(--danger);
  }

  /* 1 つの最小の幅で、入る数だけ並べて折り返す。スマートフォンの幅（390px）では 2 列 */
  .metrics {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  @media (max-width: 30rem) {
    .metrics {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.375rem;
    }
  }

  li {
    display: grid;
    min-width: 0;
  }

  /* 3 行の高さを固定し、どのカードも同じ形・同じ高さにする */
  .metric {
    position: relative;
    display: grid;
    grid-template-rows: repeat(3, auto);
    gap: 0.25rem;
    align-content: start;
    min-width: 0;
    padding: 0.5rem 0.4375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
  }

  button.metric {
    cursor: pointer;
  }

  /* 矢印は 1 行目の右端にだけ幅を取る。2・3 行目はカードの幅いっぱいを使う */
  button.metric .name {
    padding-right: 1.25rem;
  }

  button.metric:hover {
    background: var(--hover);
  }

  .arrow {
    position: absolute;
    top: 0.5rem;
    right: 0.375rem;
    color: var(--muted);
  }

  .name,
  .value,
  .detail,
  .state .badge {
    display: block;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .name {
    font-size: 0.875rem;
  }

  /*
   * バッジが値より先に幅を取り、値を右端にそろえる。入りきらなければ値を切り、バッジだけで収まらないとき（知らない
   * 長い状態）はバッジも切る
   */
  .state {
    display: flex;
    gap: 0.25rem;
    align-items: center;
    min-width: 0;
  }

  .state .badge {
    flex: 0 1 auto;
    padding: 0 0.25rem;
  }

  .value {
    flex: 1 1 0;
    font-size: 0.8125rem;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  /*
   * 呼び名と補足は、行の高さを決めて固定する。補足がなくても 1 行分の高さを取り、ほかの文字（日本語など）の
   * フォントで描いても、カードの高さが変わらないようにする
   */
  .name {
    height: calc(0.875rem * 1.5);
    line-height: 1.5;
  }

  .detail {
    height: calc(0.75rem * 1.5);
    line-height: 1.5;
  }

  /* 見出しも説明の文も切らずに折り返し、狭い幅でも一覧と画面を横に流さない */
  .descriptions {
    display: grid;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .descriptions li {
    display: grid;
    gap: 0.125rem;
    min-width: 0;
  }

  .descriptions .heading,
  .descriptions .text {
    overflow-wrap: anywhere;
  }

  .descriptions .heading {
    font-size: 0.875rem;
    font-weight: 600;
  }

  .descriptions .text {
    font-size: 0.875rem;
  }

  .detail,
  .note {
    margin: 0;
    color: var(--muted);
    font-size: 0.75rem;
  }

  .note {
    font-size: 0.875rem;
  }

  /* 色だけに頼らず、言葉を必ず出す。緑・黄・赤は、文字と枠に色を付ける（緑・黄・赤は Backlogs と、黄と赤は Recent issues の State と同じ色） */
  .badge {
    display: inline-block;
    padding: 0 0.375rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-small);
    font-size: 0.75rem;
    line-height: 1.5;
  }

  .badge.success {
    border-color: var(--success);
    color: var(--success);
  }

  .badge.muted {
    border-color: var(--border);
    color: var(--muted);
  }

  .badge.warning {
    border-color: var(--warning);
    color: var(--warning);
  }

  .badge.danger {
    border-color: var(--danger);
    color: var(--danger);
  }
</style>
