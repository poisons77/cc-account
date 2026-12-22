// The status line reports whole percents and Anthropic exact ones, so two readings of the same use
// differ by less than this.
const ROUNDING = 1;

/**
 * What was used between each reading of a trail of `[unix seconds, percent]` and the one before, as
 * `{ from, to, spent }`. A percentage that fell is a new week or a reset, and what it shows was used
 * since. A smaller fall is the same use rounded differently: only a rise above the highest reading
 * counts then, or every whole percent beside an exact one would read as a week used in an instant.
 */
export function spending(trail) {
  let highest = trail[0]?.[1];
  return trail.slice(1).map(([to, used], index) => {
    const restarted = highest - used >= ROUNDING;
    const spent = restarted ? used : Math.max(0, used - highest);
    highest = restarted ? used : Math.max(highest, used);
    return { from: trail[index][0], to, spent };
  });
}
