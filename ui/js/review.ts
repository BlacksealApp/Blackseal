export interface WorktreeRef {
  path: string;
  commonDir?: string | null;
  branch: string;
}
export function worktreeHoldingBranch<T extends WorktreeRef>(
  review: { repoRoot?: string; folder?: string; commonDir?: string | null; knownRepos?: T[] },
  branch: string,
): T | null {
  const currentRoot = review.repoRoot || review.folder || "";
  const currentCommon = review.commonDir || "";
  if (!currentCommon) return null;
  return (
    (review.knownRepos || []).find(
      (r) => r.branch === branch && r.path !== currentRoot && !!r.commonDir && r.commonDir === currentCommon,
    ) || null
  );
}
