// Sort kids movies (rated G or PG in the US) into their own folder.

// Every US movie rating (MPA) and TV content rating, for the settings page.
export const MOVIE_RATINGS = ["G", "PG", "PG-13", "R", "NC-17"];
export const TV_RATINGS = ["TV-Y", "TV-Y7", "TV-Y7-FV", "TV-G", "TV-PG", "TV-14", "TV-MA"];

// The defaults; the Review library settings can choose others.
export const KIDS_RATINGS = ["G", "PG"];
const UNRATED = new Set(["NR", "UR"]);

/**
 * True when every US rating a movie has been given is a kids rating. A movie can
 * have several (re-releases, other cuts): "not rated" ones are ignored, and any
 * stricter one rules it out, e.g. Amadeus (PG in 1984, R for the director's cut).
 * Movies with no rating are not kids movies.
 */
export function isKidsMovie(movie, kidsRatings = KIDS_RATINGS) {
  const ratings = (movie.certifications || []).filter(c => !UNRATED.has(c));
  return ratings.length > 0 && ratings.every(c => kidsRatings.includes(c));
}

// US TV content ratings meant for children (TV-PG is left out: it covers most prime-time sitcoms).
export const KIDS_TV_RATINGS = ["TV-Y", "TV-Y7", "TV-Y7-FV", "TV-G"];

/** True when a TV show has US content ratings and all of them are kids ratings. */
export function isKidsShow(show, kidsRatings = KIDS_TV_RATINGS) {
  const ratings = (show.certifications || []).filter(c => !UNRATED.has(c) && c !== "TV-NR");
  return ratings.length > 0 && ratings.every(c => kidsRatings.includes(c));
}

/*
 * info.yaml's kid_friendly: auto_yes / auto_no are worked out from the ratings with
 * the library settings (and again whenever those change); manual_yes / manual_no
 * were set by hand and are never changed automatically. The old true / false
 * values count as auto_yes / auto_no.
 */
export const KID_FRIENDLY_VALUES = ["auto_yes", "auto_no", "manual_yes", "manual_no"];

/**
 * A kid_friendly value read back as "auto_yes" etc., or null when it is missing or
 * unknown: the section form ({ value: true, method: "auto" }) or the older flat one.
 */
export function parseKidFriendly(value) {
  if (value && typeof value === "object") {
    const answer = value.value === true || value.value === "true" ? "yes" : value.value === false || value.value === "false" ? "no" : null;
    if (!answer) return null;
    return `${String(value.method).trim().toLowerCase() === "manual" ? "manual" : "auto"}_${answer}`;
  }
  const v = String(value ?? "").trim().toLowerCase();
  if (KID_FRIENDLY_VALUES.includes(v)) return v;
  if (v === "true") return "auto_yes";
  if (v === "false") return "auto_no";
  return null;
}

export const isManualKids = value => typeof value === "string" && value.startsWith("manual_");
export const kidsOf = value => value === "auto_yes" || value === "manual_yes";
export const kidFriendlyValue = (kids, manual = false) => `${manual ? "manual" : "auto"}_${kids ? "yes" : "no"}`;
