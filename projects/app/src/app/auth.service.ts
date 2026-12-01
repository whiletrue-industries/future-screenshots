import { Injectable, inject, signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { Auth, User } from '@angular/fire/auth';
import { Router } from '@angular/router';
import { filter, Observable, ReplaySubject, switchMap, tap } from 'rxjs';
import { PlatformService } from '../platform.service';

/** Why the admin was signed out, shown on the sign-in page. */
export type LogoutReason = 'unauthorized';

@Injectable({
  providedIn: 'root'
})
export class AuthService {
  private afAuth = inject(Auth);
  private router = inject(Router);
  private platform = inject(PlatformService);

  user = new ReplaySubject<User | null>(1);
  token = signal<string | null>(null);
  /** Email of the signed-in Firebase user, or null when signed out. */
  email = signal<string | null>(null);
  /** Set by `logout()` when the sign-out was not the user's own choice; cleared on the next sign-in. */
  logoutReason = signal<LogoutReason | null>(null);

  /** Emits the Firebase ID token once it is available (never null). */
  readonly token$: Observable<string> = toObservable(this.token).pipe(
    filter((token): token is string => !!token)
  );

  constructor() {
    this.platform.browser(() => {
      this.afAuth.onIdTokenChanged(user => {
        this.user.next(user);
      });
      this.user.pipe(
        tap(user => {
          this.email.set(user?.email ?? null);
          if (!user) {
            console.log('User is not logged in');
            this.token.set(null);
          }
        }),
        filter(user => !!user),
        switchMap(user => {
          const authToken = user.getIdToken();
          return authToken;
        }),
      ).subscribe((token) => {
        this.token.set(token);
      });
    });
  }

  /**
   * Signs out of Firebase and returns to the sign-in page.
   * Pass a `reason` when the sign-out is automatic, so the sign-in page can explain it.
   */
  logout(reason: LogoutReason | null = null): void {
    this.logoutReason.set(reason);
    this.token.set(null);
    this.afAuth.signOut()
      .catch(error => console.error('Sign-out failed:', error))
      .finally(() => this.router.navigate(['/admin/login']));
  }
}
