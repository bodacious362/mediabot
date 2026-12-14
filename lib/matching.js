// info.yaml's matching section: how a title got its match on TheMovieDB, and whether that is settled.
//
//   matching:
//     status: complete             (or suggested: someone should confirm it; or not_started)
//     method: manual               (picked by someone; or auto)
//     auto_match_confidence: 97
//     matched_on: "2026-11-02"
//     review_required: false
//     review_reason: null          (why, when it is true)
//
// The Review page sorts titles by what this comes down to:
//
//   confirmed        complete, manual
//   auto             complete, auto
//   review           complete or suggested, with review_required (suggested: always)
//   mismatch         not_started, with review_required: the match it has is wrong
//   not_categorised  anything else
//
// Files from before there was this section have those words as `confidence`, at the top level.

export const REVIEW_STATUSES = ["confirmed", "auto", "review", "mismatch", "not_categorised"];

export const NOT_STARTED = Object.freeze({
  status: "not_started", method: null, auto_match_confidence: null, matched_on: null, review_required: false, review_reason: null
});

const word = value => String(value ?? "").trim().toLowerCase();

/** The review status for an info.yaml's values (or null when there is none). */
export function reviewStatus(info) {
  const { status, method, review_required: flagged } = info?.matching || {};
  const required = flagged === true || word(flagged) === "true";
  switch (word(status)) {
    case "complete": return required ? "review" : word(method) === "manual" ? "confirmed" : "auto";
    case "suggested": return "review";
    case "not_started": return required ? "mismatch" : "not_categorised";
    default: return "not_categorised";
  }
}

/** What to set in the matching section for a review status; `reason`: why it needs a look. The rest of the section stays. */
export function matchingFor(status, reason = null) {
  const settled = { review_required: false, review_reason: null };
  switch (status) {
    case "confirmed": return { status: "complete", method: "manual", ...settled };
    case "auto": return { status: "complete", method: "auto", ...settled };
    case "review": return { status: "suggested", review_required: true, review_reason: reason };
    case "mismatch": return { status: "not_started", review_required: true, review_reason: reason };
    default: throw new Error("Invalid match status");
  }
}

/** The matching section for the old layout's `confidence`, `auto_match_confidence` and `matched_on`. */
export function matchingFromConfidence({ confidence, auto_match_confidence = null, matched_on = null }) {
  const old = word(confidence);
  const known = { ...NOT_STARTED, auto_match_confidence, matched_on };
  if (old === "confirmed" || old === "auto") return { ...known, ...matchingFor(old) };
  if (old === "review") return { ...known, method: "auto", ...matchingFor(old, "The matching rules would not have picked this without asking") };
  if (old === "mismatch") return { ...known, method: "auto", ...matchingFor(old, "Marked as a mismatch") };
  return { ...known, review_reason: old ? `Unknown confidence: ${confidence}` : null };
}
