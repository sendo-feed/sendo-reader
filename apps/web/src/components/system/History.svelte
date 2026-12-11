<script lang="ts">
  import type { AdminRange, AdminSamples } from "@sendo-reader/core";
  import { truncate } from "../../lib/format";
  import { formatBytes } from "../../lib/settings/content-storage.svelte";
  import { admin } from "../../lib/system/admin";
  import {
    backlogNames,
    backlogSeries,
    jobQueueSeries,
    jobTypes,
    memorySeries,
    storageSeries,
  } from "../../lib/system/system-charts";
  import { type AdminFatal, adminFatal } from "../../lib/system-status.svelte";
  import Problem from "../settings/Problem.svelte";
  import LineChart from "./LineChart.svelte";

  /**
   * 時間の変化のグラフ（docs/decisions/system.md の 4）。選んだ期間の端（range）で sendo の標本を読み、
   * 積み残しとジョブの表は仕組み・種類ごとの小さなグラフ、保存容量とメモリは 1 つずつのグラフで出す。期間の端は
   * routes/System.svelte で 1 回だけ決める。標本から線を作るのは lib/system/system-charts.ts（区切りで欠けを見分けて線を
   * 切る）、描くのは LineChart.svelte。
   *
   * 開いたときと、期間（range）が変わったときに読む。自動では読み直さない。期間が変わったら、読みかけの
   * 求めを中断し、届いても使わない。Retry も同じ端で読む。管理者でない（403）なら、onFatal で
   * 画面全体を替えてもらう（6）
   */
  let { range, onFatal }: { range: AdminRange; onFatal: (fatal: AdminFatal) => void } = $props();

  let data = $state<AdminSamples | null>(null);
  let error = $state<unknown>(null);
  let loading = $state(false);
  /** Retry で、同じ端のまま読み直すための数 */
  let attempt = $state(0);

  $effect(() => {
    const current = range;
    void attempt;
    const controller = new AbortController();
    loading = true;
    error = null;
    admin.samples(current, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        data = result;
        loading = false;
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        loading = false;
        const fatal = adminFatal(failure);
        if (fatal !== null) {
          onFatal(fatal);
          return;
        }
        // 前の期間のグラフは、選んだ期間と違うので残さない
        data = null;
        error = failure;
      },
    );
    return () => controller.abort();
  });

  function formatCount(value: number): string {
    if (value >= 10_000) {
      return new Intl.NumberFormat("en", { notation: "compact" }).format(value);
    }
    return Number.isInteger(value) ? value.toLocaleString() : value.toFixed(1);
  }

  const names = $derived(data === null ? [] : backlogNames(data));
  const types = $derived(data === null ? [] : jobTypes(data));
</script>

<div class="history" aria-busy={loading}>
  {#if error !== null}
    <Problem {error} retry={() => attempt++} retryLabel="Retry" busy={loading} />
  {:else if data === null}
    <p class="muted" role="status">読み込んでいます…</p>
  {:else}
    {#if loading}
      <p class="muted" role="status">読み込んでいます…</p>
    {/if}
    {#if data.samples.length === 0}
      <p class="muted">この期間の標本はまだありません。</p>
    {:else}
      <div class="charts" class:refreshing={loading}>
        <div class="group">
          <h3>Backlogs</h3>
          {#if names.length === 0}
            <p class="muted">この期間、仕組みの報告はありませんでした。</p>
          {:else}
            <div class="multiples">
              {#each names as name (name)}
                <figure>
                  <figcaption>{truncate(name, 64)}</figcaption>
                  <LineChart
                    label={`Backlog ${name}`}
                    series={[backlogSeries(data, name)]}
                    range={data}
                    format={formatCount}
                    integer
                  />
                </figure>
              {/each}
            </div>
          {/if}
        </div>

        <div class="group">
          <h3>Job queue</h3>
          {#if types.length === 0}
            <p class="muted">この期間、ジョブの表は空でした。</p>
          {:else}
            <div class="multiples">
              {#each types as type (type)}
                <figure>
                  <figcaption>{truncate(type, 64)}</figcaption>
                  <LineChart
                    label={`Job queue ${type}`}
                    series={jobQueueSeries(data, type)}
                    range={data}
                    format={formatCount}
                    integer
                  />
                </figure>
              {/each}
            </div>
          {/if}
        </div>

        <div class="group">
          <h3>Storage and memory</h3>
          <div class="pair">
            <figure>
              <figcaption>Storage</figcaption>
              <LineChart
                label="Storage"
                series={storageSeries(data)}
                range={data}
                format={formatBytes}
              />
            </figure>
            <figure>
              <figcaption>Memory</figcaption>
              <LineChart
                label="Memory"
                series={memorySeries(data)}
                range={data}
                format={formatBytes}
              />
            </figure>
          </div>
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .history {
    display: grid;
    gap: 1rem;
  }

  .charts {
    display: grid;
    gap: 1.25rem;
    transition: opacity 0.15s;
  }

  /* 読み直している間は、前のグラフを薄くして残す（枠を動かさない） */
  .refreshing {
    opacity: 0.5;
  }

  .group {
    display: grid;
    gap: 0.5rem;
  }

  h3 {
    margin: 0;
    font-size: 0.875rem;
  }

  .multiples {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr));
    gap: 0.75rem;
  }

  .pair {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
    gap: 0.75rem;
  }

  figure {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
    margin: 0;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-small);
  }

  figcaption {
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }

  .muted {
    margin: 0;
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
