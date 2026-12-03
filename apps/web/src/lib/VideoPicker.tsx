import { Link } from "react-router";
import type { VideoList } from "@studio/contracts";
import { useApi } from "./useApi.ts";

const STATUS_LABEL: Record<string, string> = {
  producing: "제작 중",
  awaiting_draft: "초안 확정 대기",
  uploading: "업로드 중",
  awaiting_approval: "승인 대기",
  publishing: "게시 중",
  published: "게시됨",
  done: "끝",
};

/** Video list for screens that work on one video: each row links to `<basePath>/<video id>`. */
export function VideoPicker({ basePath, heading }: { basePath: string; heading: string }) {
  const { data, error } = useApi<VideoList>("/videos");
  return (
    <section>
      <h1 className="page-title">{heading}</h1>
      <p className="muted">영상을 고르세요.</p>
      {error && <p role="alert">{error}</p>}
      {data && data.videos.length === 0 && (
        <p>
          영상이 없습니다. <Link to="/order">주문하기</Link>
        </p>
      )}
      <ul className="video-list" data-testid="video-list">
        {data?.videos.map((v) => (
          <li key={v.id}>
            <Link to={`${basePath}/${v.id}`}>
              <span className={`dot-state video-${v.status}`} aria-hidden="true" />
              <span className="row-name">{v.title ?? v.source.path}</span>
              <span className="muted mono row-id">{v.id}</span>
              <span className="muted">{STATUS_LABEL[v.status] ?? v.status}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
