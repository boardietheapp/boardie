(() => {
  const SUPABASE_URL = 'https://btokprmspwebfddztnho.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_p53asdfUCod7Iu6wkh0dVA_Z1yrdhOp';
  const authClient = window.boardieSupabase
    || window.supabase?.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  if (authClient) window.boardieSupabase = authClient;
  const authForm = document.getElementById('authForm');
  const submitButton = document.getElementById('authSubmitBtn');
  const message = document.createElement('p');
  const emailInput = document.getElementById('authEmail');
  const PENDING_CHECKOUT_MAX_AGE_MS = 30 * 60 * 1000;
  const PENDING_PAYMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

  message.className = 'hidden text-sm';
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  authForm.insertBefore(message, submitButton);

  const recoveryActions = document.createElement('div');
  recoveryActions.className = 'flex flex-wrap justify-between gap-x-4 gap-y-2 text-xs';
  const resendConfirmationButton = document.createElement('button');
  resendConfirmationButton.type = 'button';
  resendConfirmationButton.className = 'hidden text-[#A855F7] hover:text-[#C084FC] underline';
  resendConfirmationButton.textContent = 'Resend confirmation email';
  const resetPasswordButton = document.createElement('button');
  resetPasswordButton.type = 'button';
  resetPasswordButton.className = 'text-[#A855F7] hover:text-[#C084FC] underline';
  resetPasswordButton.textContent = 'Forgot password?';
  recoveryActions.append(resendConfirmationButton, resetPasswordButton);
  submitButton.after(recoveryActions);

  window.updateAuthRecoveryActions = function (mode) {
    resendConfirmationButton.classList.toggle('hidden', mode !== 'signup');
    resetPasswordButton.classList.toggle('hidden', mode !== 'login');
  };
  window.updateAuthRecoveryActions('login');

  function showMessage(text, isError = false) {
    message.textContent = text;
    message.className = isError
      ? 'text-sm text-red-400'
      : 'text-sm text-[#34D399]';
  }

  function getPendingCheckout() {
    try {
      const rawPendingCheckout = sessionStorage.getItem('boardie_pending_checkout');
      if (!rawPendingCheckout) return null;

      const pendingCheckout = JSON.parse(rawPendingCheckout);
      const createdAt = Date.parse(pendingCheckout?.createdAt || '');
      const age = Date.now() - createdAt;
      if (
        ['pro', 'team'].includes(pendingCheckout?.planKey)
        && ['monthly', 'annual'].includes(pendingCheckout?.billingCycle)
        && Number.isFinite(createdAt)
        && age >= 0
        && age <= PENDING_CHECKOUT_MAX_AGE_MS
      ) {
        return pendingCheckout;
      }

      sessionStorage.removeItem('boardie_pending_checkout');
    } catch (error) {
      console.warn('Could not read the pending checkout:', error);
      try {
        sessionStorage.removeItem('boardie_pending_checkout');
      } catch (storageError) {
        console.warn('Could not clear the pending checkout:', storageError);
      }
    }
    return null;
  }

  function getPendingPaymentReference() {
    try {
      const reference = sessionStorage.getItem('boardie_pending_payment_reference') || '';
      const createdAt = Date.parse(sessionStorage.getItem('boardie_pending_payment_reference_at') || '');
      const age = Date.now() - createdAt;
      if (reference && Number.isFinite(createdAt) && age >= 0 && age <= PENDING_PAYMENT_MAX_AGE_MS) {
        return reference;
      }
      sessionStorage.removeItem('boardie_pending_payment_reference');
      sessionStorage.removeItem('boardie_pending_payment_reference_at');
    } catch (error) {
      console.warn('Could not read the pending payment verification:', error);
    }
    return '';
  }

  async function runRecoveryAction(button, action) {
    message.className = 'hidden text-sm';
    const email = emailInput.value.trim();
    emailInput.value = email;
    if (!email || !emailInput.checkValidity()) {
      emailInput.reportValidity();
      return;
    }
    if (!authClient) {
      showMessage('Authentication is unavailable right now. Please try again later.', true);
      return;
    }

    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = 'Please wait...';
    try {
      await action(email);
    } catch (error) {
      console.error('Could not complete the account recovery request:', error);
      showMessage(error?.message || 'Could not send the account recovery email. Please try again.', true);
    } finally {
      button.disabled = false;
      button.textContent = originalText;
    }
  }

  resendConfirmationButton.addEventListener('click', () => {
    runRecoveryAction(resendConfirmationButton, async (email) => {
      const redirectTo = new URL('studio.html', window.location.href).href;
      const { error } = await authClient.auth.resend({
        type: 'signup',
        email,
        options: { emailRedirectTo: redirectTo }
      });
      if (error) throw error;
      showMessage('If this address has an unconfirmed account, a confirmation email will be sent.');
    });
  });

  resetPasswordButton.addEventListener('click', () => {
    runRecoveryAction(resetPasswordButton, async (email) => {
      const redirectTo = new URL('reset-password.html', window.location.href).href;
      const { error } = await authClient.auth.resetPasswordForEmail(email, { redirectTo });
      if (error) throw error;
      showMessage('If an account exists for this address, password reset instructions will be sent.');
    });
  });

  function updateMarketingAuthLinks(isAuthenticated) {
    const headerAuthActions = document.getElementById('headerAuthActions');
    const headerStudioLink = document.getElementById('headerStudioLink');
    const footerLoginItem = document.getElementById('footerLoginItem');
    const footerSignupItem = document.getElementById('footerSignupItem');
    const footerStudioItem = document.getElementById('footerStudioItem');

    headerAuthActions?.classList.toggle('hidden', isAuthenticated);
    headerStudioLink?.classList.toggle('hidden', !isAuthenticated);
    footerLoginItem?.classList.toggle('hidden', isAuthenticated);
    footerSignupItem?.classList.toggle('hidden', isAuthenticated);
    footerStudioItem?.classList.toggle('hidden', !isAuthenticated);
    document.querySelectorAll('[data-auth-guest-cta]').forEach((element) => {
      element.classList.toggle('hidden', isAuthenticated);
    });
    document.querySelectorAll('[data-authenticated-cta]').forEach((element) => {
      element.classList.toggle('hidden', !isAuthenticated);
    });
  }

  if (authClient) {
    authClient.auth.onAuthStateChange((_event, session) => {
      updateMarketingAuthLinks(Boolean(session?.user));
    });

    authClient.auth.getSession().then(({ data, error }) => {
      if (error) throw error;
      updateMarketingAuthLinks(Boolean(data?.session?.user));
    }).catch((error) => {
      console.warn('Could not check marketing page auth session:', error);
    });
  }

  window.handleAuthSubmit = async function (event) {
    event.preventDefault();
    message.className = 'hidden text-sm';

    if (!authClient) {
      showMessage('Authentication is unavailable right now. Please try again later.', true);
      return;
    }

    const email = document.getElementById('authEmail').value.trim();
    emailInput.value = email;
    const password = document.getElementById('authPassword').value;
    const isSignup = currentAuthMode === 'signup';
    const name = document.getElementById('authName').value.trim();
    const role = document.getElementById('authRole').value;
    const originalButtonText = submitButton.textContent;
    let teamInviteToken = '';
    try {
      teamInviteToken = sessionStorage.getItem('boardie_pending_team_invite') || '';
    } catch (error) {
      console.warn('Could not read the pending Team invitation:', error);
    }
    const studioRedirect = new URL('studio.html', window.location.href);
    if (/^[0-9a-f]{64}$/.test(teamInviteToken)) {
      studioRedirect.searchParams.set('teamInvite', teamInviteToken);
    }

    submitButton.disabled = true;
    submitButton.textContent = 'Please wait...';

    try {
      const { data, error } = isSignup
        ? await authClient.auth.signUp({
            email,
            password,
            options: {
              data: { full_name: name, role },
              emailRedirectTo: studioRedirect.href
            }
          })
        : await authClient.auth.signInWithPassword({ email, password });

      if (error) throw error;

      if (!data.session || !data.user) {
        showMessage(isSignup
          ? 'Account created. Follow the confirmation link sent to your email to finish signing in.'
          : 'Sign-in did not return an active session. Check your account status and try again.', true);
        return;
      }

      let existing = {};
      try {
        const savedProfile = JSON.parse(localStorage.getItem('boardie_user') || 'null') || {};
        if (savedProfile.authUserId === data.user.id) existing = savedProfile;
      } catch (error) {
        console.warn('Could not read the saved boardie profile:', error);
      }

      try {
        localStorage.setItem('boardie_user', JSON.stringify({
          ...existing,
          authUserId: data.user.id,
          name: isSignup ? name : (existing.name || data.user.user_metadata?.full_name || email.split('@')[0]),
          email: data.user.email || email,
          role: isSignup ? role : (existing.role || data.user.user_metadata?.role || 'creator'),
          loggedInAt: new Date().toISOString()
        }));
      } catch (error) {
        console.warn('Could not save the boardie profile locally:', error);
      }
      let pendingCheckout = null;
      let pendingPaymentReference = '';
      try {
        pendingCheckout = getPendingCheckout();
        pendingPaymentReference = getPendingPaymentReference();
      } catch (error) {
        console.warn('Could not check for a pending billing action:', error);
      }
      if (pendingPaymentReference) {
        try {
          sessionStorage.removeItem('boardie_pending_payment_reference');
          sessionStorage.removeItem('boardie_pending_payment_reference_at');
          sessionStorage.removeItem('boardie_pending_checkout');
        } catch (error) {
          console.warn('Could not clear the pending payment verification:', error);
        }
        window.location.href = `pricing.html?reference=${encodeURIComponent(pendingPaymentReference)}`;
      } else if (/^[0-9a-f]{64}$/.test(teamInviteToken)) {
        sessionStorage.removeItem('boardie_pending_team_invite');
        sessionStorage.removeItem('boardie_pending_checkout');
        window.location.href = studioRedirect.href;
      } else {
        window.location.href = pendingCheckout ? 'pricing.html?resumeCheckout=1' : 'studio.html';
      }
    } catch (error) {
      const isUnconfirmedEmail = error?.code === 'email_not_confirmed'
        || /email not confirmed/i.test(error?.message || '');
      showMessage(isUnconfirmedEmail
        ? 'This account still needs email confirmation. Use “Resend confirmation email” above.'
        : (error?.message || 'Could not authenticate. Please try again.'), true);
    } finally {
      submitButton.disabled = false;
      submitButton.textContent = originalButtonText;
    }
  };
})();
