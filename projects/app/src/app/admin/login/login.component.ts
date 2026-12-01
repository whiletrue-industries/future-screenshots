import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Auth, GoogleAuthProvider, AuthProvider, signInWithPopup } from '@angular/fire/auth';
import { filter, take } from 'rxjs';
import { AuthService } from '../../auth.service';
import { Router } from '@angular/router';

@Component({
  selector: 'app-login',
  imports: [],
  templateUrl: './login.component.html',
  styleUrl: './login.component.less',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class LoginComponent {
  private afAuth = inject(Auth);
  private auth = inject(AuthService);
  private router = inject(Router);

  /** Why the user was signed out, when it wasn't their choice. */
  logoutReason = this.auth.logoutReason;

  loginGoogle() {
    const provider = new GoogleAuthProvider();
    // Always show Google's account chooser, so a rejected account can be swapped for another.
    provider.setCustomParameters({ prompt: 'select_account' });
    this.login(provider);
  }

  login(provider: AuthProvider) {
    signInWithPopup(this.afAuth, provider);
    this.auth.user.pipe(filter((user) => !!user),take(1)).subscribe(user => {
      if (user) {
        // User is logged in - redirect to home
        this.auth.logoutReason.set(null);
        this.router.navigate(['/admin']);
      }
    });
  }
}
