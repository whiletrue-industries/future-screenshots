import { afterNextRender, ChangeDetectionStrategy, Component, computed, ElementRef, inject, input, output, viewChild } from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';

import { AssumptionsItem, assumptionsFormEmbedUrl } from '../assumptions-form';

/**
 * The showcase sidebar – a bottom drawer on phones – with the assumptions form
 * for the item the viewer zoomed into. Non-modal: the showcase keeps the item
 * in view beside or above it while the viewer describes it.
 */
@Component({
  selector: 'app-assumptions-sidebar',
  template: `
    <div class='panel' role='dialog' aria-label='Record your assumptions'>
      <button #closeButton type='button' class='close' (click)='close.emit()' aria-label='Close the assumptions form' title='Close (Esc)'>
        <svg viewBox='0 0 24 24' aria-hidden='true'>
          <path d='M6 6l12 12M18 6L6 18' stroke='currentColor' stroke-width='2' stroke-linecap='round'/>
        </svg>
      </button>
      <iframe [src]='formUrl()' class='form' title='Record your assumptions'></iframe>
    </div>
  `,
  styleUrl: './assumptions-sidebar.component.less',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class AssumptionsSidebarComponent {
  workspaceId = input.required<string>();
  item = input.required<AssumptionsItem>();

  close = output<void>();

  private sanitizer = inject(DomSanitizer);
  private closeButton = viewChild.required<ElementRef<HTMLButtonElement>>('closeButton');

  // Built from a fixed Tally origin; only the query parameters vary
  formUrl = computed(() =>
    this.sanitizer.bypassSecurityTrustResourceUrl(assumptionsFormEmbedUrl(this.workspaceId(), this.item()))
  );

  constructor() {
    // Move focus into the panel as it opens
    afterNextRender(() => this.closeButton().nativeElement.focus());
  }
}
