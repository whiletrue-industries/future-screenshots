/** An item the viewer is invited to record their assumptions about. */
export interface AssumptionsItem {
  id: string;
  /** The item's screenshot; null when it has none. */
  screenshotUrl: string | null;
}

/** The Tally form that collects a viewer's assumptions about a screenshot. */
const ASSUMPTIONS_FORM_ID = '0V8BRZ';

/**
 * URL of the assumptions form embedded in the showcase sidebar. Tally reads
 * the workspace, item and screenshot into the form's hidden fields.
 */
export function assumptionsFormEmbedUrl(workspaceId: string, item: AssumptionsItem): string {
  const url = new URL(`https://tally.so/embed/${ASSUMPTIONS_FORM_ID}`);
  url.searchParams.set('workspace_id', workspaceId);
  url.searchParams.set('item_id', item.id);
  if (item.screenshotUrl) {
    url.searchParams.set('screenshot_url', item.screenshotUrl);
  }
  // Embed options: left-aligned, on the sidebar's own background
  url.searchParams.set('alignLeft', '1');
  url.searchParams.set('transparentBackground', '1');
  return url.toString();
}
