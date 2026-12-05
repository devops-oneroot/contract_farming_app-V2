import { useRef, useState } from 'react';
import { StyleSheet, type TextInput as RNTextInput } from 'react-native';
import { Text } from '@/components/exo-text';

import { AUTH, AuthButton, AuthError, AuthField, AuthHeading, AuthScaffold } from '@/components/auth-scaffold';
import { useAuth } from '@/context/auth';
import { useFieldErrors } from '@/hooks/use-field-errors';
import { api } from '@/lib/api';
import { versionWithDate } from '@/lib/app-version';
import { asMobile, DEFAULT_PASSWORD_PREFIX, LIMITS, mobileError, mobileHint, passwordError } from '@/lib/validation';

function AuthNote({ text }: { text: string }) {
  return <Text style={styles.note}>{text}</Text>;
}

export default function LoginScreen() {
  const { signIn } = useAuth();

  const [mobile, setMobile] = useState('');
  // Prefilled with the default-password prefix so most people only type their
  // number after it. It is an ordinary value: they can edit or clear it.
  const [password, setPassword] = useState(DEFAULT_PASSWORD_PREFIX);
  const [mobileBlurred, setMobileBlurred] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Server / network problems that are not about one field.
  const [error, setError] = useState<string | null>(null);
  // What is wrong with each field, shown in red under it.
  const { errors, check, clear, set } = useFieldErrors<'mobile' | 'password'>();
  const passwordRef = useRef<RNTextInput>(null);

  const onSignIn = async () => {
    setError(null);
    const ok = check({
      mobile: mobileError(mobile, { label: 'phone number' }),
      password: passwordError(password),
    });
    if (!ok) return;

    setSubmitting(true);
    try {
      await signIn(await api.login(mobile.trim(), password));
      // RootNavigation redirects to home once user is set.
    } catch (e: any) {
      const msg: string = e?.message || 'Could not sign in. Is the backend running?';
      if (/password/i.test(msg)) set('password', msg);
      else if (/number|registered/i.test(msg)) set('mobile', msg);
      else setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthScaffold variant="signin" title="Welcome back" subtitle="Sign in to manage your farms and field work.">
      <AuthHeading title="Sign in" subtitle="Use the phone number you registered with." />

      <AuthField
        label="Phone number"
        icon="call-outline"
        value={mobile}
        onChangeText={(t) => {
          setMobile(asMobile(t));
          clear('mobile');
        }}
        onBlur={() => setMobileBlurred(true)}
        placeholder="10-digit phone number"
        keyboardType="phone-pad"
        textContentType="telephoneNumber"
        autoComplete="tel"
        maxLength={10}
        returnKeyType="next"
        onSubmitEditing={() => passwordRef.current?.focus()}
        errorText={errors.mobile ?? mobileHint(mobile, mobileBlurred)}
      />

      <AuthField
        inputRef={passwordRef}
        secure
        label="Password"
        icon="lock-closed-outline"
        value={password}
        onChangeText={(t) => {
          setPassword(t);
          clear('password');
        }}
        placeholder="Enter your password"
        textContentType="password"
        autoComplete="password"
        // The default password is Oneroot@ + 10 digits: 18 characters.
        maxLength={LIMITS.passwordMax}
        returnKeyType="go"
        onSubmitEditing={onSignIn}
        errorText={errors.password}
        hint="Oneroot@ is filled in for you - type your phone number after it (Eg: Oneroot@9876543210). Clear it if your password is different."
      />

      <AuthError message={error} />

      <AuthButton label="Sign In" onPress={onSignIn} loading={submitting} />

      {/* No sign-up: accounts are created by a senior agronomist. */}
      <AuthNote text="New to OneRoot? Ask your senior agronomist to create your account." />

      {/* Which build this is, so support can tell from a screenshot of the sign-in screen. */}
      <Text style={styles.version}>{versionWithDate()}</Text>
    </AuthScaffold>
  );
}

const styles = StyleSheet.create({
  note: { marginTop: 18, textAlign: 'center', fontSize: 13, color: AUTH.subtitle },
  version: { marginTop: 14, textAlign: 'center', fontSize: 11, color: AUTH.subtitle, opacity: 0.8 },
});
