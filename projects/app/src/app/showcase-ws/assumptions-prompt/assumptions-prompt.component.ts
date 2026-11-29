import { ChangeDetectionStrategy, Component, ElementRef, output, viewChild } from '@angular/core';

/**
 * A small notification, shown after the showcase zooms into a clicked
 * screenshot, that invites the viewer to record their assumptions about it.
 * Its action opens the assumptions form in the showcase sidebar.
 */
@Component({
  selector: 'app-assumptions-prompt',
  template: `
    <div class='prompt' role='status' aria-live='polite'>
      <p class='question'>What do you see? What makes this possible?</p>
      <button #openButton type='button' class='form-link' (click)='open.emit()' aria-haspopup='dialog'>
        Record your assumptions
      </button>
      <button type='button' class='close' (click)='dismiss.emit()' aria-label='Dismiss'>
        <svg viewBox='0 0 24 24' aria-hidden='true'>
          <path d='M6 6l12 12M18 6L6 18' stroke='currentColor' stroke-width='2' stroke-linecap='round'/>
        </svg>
      </button>
    </div>
  `,
  styleUrl: './assumptions-prompt.component.less',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class AssumptionsPromptComponent {
  open = output<void>();
  dismiss = output<void>();

  private openButton = viewChild.required<ElementRef<HTMLButtonElement>>('openButton');

  /** Focus the prompt's action, e.g. when the viewer comes back from the form. */
  focus(): void {
    this.openButton().nativeElement.focus();
  }
}
