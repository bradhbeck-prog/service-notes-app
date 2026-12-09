import { uuid } from "./mileage.mjs";

export function mileageReviewTarget(params) {
  const participantId = params.get("participantId");
  const id = params.get("reviewMileage");
  const source = params.get("source");
  return uuid(participantId) && uuid(id) && ["worker", "worker-standalone"].includes(source)
    ? { participantId, id, source } : null;
}

export function mileageReviewPath(target, page = "/cle") {
  const query = new URLSearchParams({ participantId: target.participantId, reviewMileage: target.id, source: target.source });
  return `${page}?${query}`;
}
