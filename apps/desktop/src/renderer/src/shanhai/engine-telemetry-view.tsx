/* eslint-disable no-restricted-syntax -- Approved Shanhai custom comp intentionally uses fixed zh-CN copy. */
import { useMemo } from "react";
import type { ChatTimelineItem } from "@multica/core/chat";
import { useT } from "@multica/views/i18n";
import {
  parseShanhaiEngineTelemetry,
  type ShanhaiEngine,
  type ShanhaiEngineChannel,
} from "./engine-telemetry";

const ENGINE_LABELS: Record<ShanhaiEngine, string> = {
  "DC-KNOWLEDGE": "控保逻辑溯源 // DC-KNOWLEDGE",
  "DRAWING-KB": "一二次图纸拓扑 // DRAWING-KB",
  "PROJECT-DC": "断路器白盒机理 // PROJECT-DC",
};

function EngineChannel({ channel }: { channel: ShanhaiEngineChannel }) {
  const { t } = useT("agents");
  const running = channel.status === "EXEC";
  const failed = channel.status === "FAILED";
  return (
    <details
      className="shanhai-engine-channel"
      data-engine={channel.engine}
      data-status={channel.status}
    >
      <summary>
        <span className="shanhai-engine-name">{ENGINE_LABELS[channel.engine]}</span>
        <span
          className={running
            ? "shanhai-engine-status exec"
            : failed
              ? "shanhai-engine-status failed"
              : "shanhai-engine-status verified"}
          aria-label={running ? "引擎执行中" : failed ? "引擎执行失败" : "引擎回执已核验"}
        >
          <i aria-hidden="true" />{channel.status}
        </span>
        {channel.entities.length > 0 && (
          <span className="shanhai-engine-entities" aria-label="核心命中实体">
            {channel.entities.map((entity) => <code key={entity}>{entity}</code>)}
          </span>
        )}
        <span className="shanhai-engine-evidence-action">
          {running ? "等待回执" : failed ? "错误原文" : "原始证据"}<b aria-hidden="true">＋</b>
        </span>
      </summary>
      <div className="shanhai-engine-evidence">
        {channel.summary && <p>{channel.summary}</p>}
        {channel.evidence.map((evidence) => (
          <section key={evidence.id}>
            <header>ENGINE STDOUT // {evidence.tool}</header>
            {evidence.truncated && (
              <p className="shanhai-engine-truncated" role="note">
                {t(($) => $.transcript.output_truncated_note)}
              </p>
            )}
            <pre>{[
              evidence.command && `$ ${evidence.command}`,
              evidence.output || (running ? "等待引擎原始回执…" : ""),
            ].filter(Boolean).join("\n\n")}</pre>
          </section>
        ))}
      </div>
    </details>
  );
}

export function ShanhaiEngineTelemetry({ items }: { items: readonly ChatTimelineItem[] }) {
  const channels = useMemo(() => parseShanhaiEngineTelemetry(items), [items]);
  if (channels.length === 0) return null;
  return (
    <section className="shanhai-engine-telemetry" aria-label="三库确定性引擎实时遥测">
      <header>
        <span>DETERMINISTIC ENGINE // LIVE TELEMETRY</span>
        <span>{channels.length} CHANNEL{channels.length > 1 ? "S" : ""}</span>
      </header>
      <div className="shanhai-engine-rail">
        {channels.map((channel) => <EngineChannel key={channel.engine} channel={channel} />)}
      </div>
    </section>
  );
}

export function renderShanhaiEngineTelemetry(items: readonly ChatTimelineItem[]) {
  return <ShanhaiEngineTelemetry items={items} />;
}
