"use client";

import { useEffect, useState } from "react";
import { supabase } from "../../lib/supabase";
import { mileageReviewPath, mileageReviewTarget } from "../../lib/mileage-review-link.mjs";

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [resetMessage, setResetMessage] = useState("");
  const [resetSending, setResetSending] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("password") === "updated") {
      setMessage("Password updated. Sign in with your new password.");
      params.delete("password");
      window.history.replaceState({}, document.title, window.location.pathname + (params.size ? "?" + params : ""));
    }
  }, []);

async function handleRequestPasswordReset() {
  const normalizedEmail = email.trim().toLowerCase();

  if (!normalizedEmail) {
    setResetMessage("Enter your email address first, then tap the reset link.");
    return;
  }

  setResetSending(true);
  setResetMessage("");

  try {
    const response = await fetch("/api/auth/request-password-reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: normalizedEmail }),
    });

    const result = await response.json();
    setResetMessage(
      result.message ||
        "If that email has an active DreamNote account, a reset link has been sent. Check spam too."
    );
  } catch {
    setResetMessage("The reset request could not be sent. Please try again.");
  } finally {
    setResetSending(false);
  }
}

async function handleLogin(e) {
  e.preventDefault();
  setMessage("");

  const normalizedEmail = email.trim().toLowerCase();

  const { data: loginData, error } = await supabase.auth.signInWithPassword({
    email: normalizedEmail,
    password,
  });

  if (error) {
    setMessage(error.message);
    return;
  }

  const user = loginData.user;
  const review = mileageReviewTarget(new URLSearchParams(window.location.search));
  if (review) {
    window.location.href = mileageReviewPath(review);
    return;
  }

  const { data: adminMembership, error: membershipError } = await supabase
    .from("workspace_memberships")
    .select("role")
    .eq("user_id", user.id)
    .eq("active", true)
    .in("role", ["owner", "admin"])
    .limit(1)
    .maybeSingle();

  if (membershipError) {
    setMessage(membershipError.message);
    return;
  }

  if (adminMembership) {
    window.location.href = "/admin";
    return;
  }

  const { data: worker, error: workerError } = await supabase
    .from("workers")
    .select("id")
    .eq("auth_user_id", user.id)
    .eq("active", true)
    .maybeSingle();

  if (workerError) {
    setMessage(workerError.message);
    return;
  }

  if (worker) {
    window.location.href = "/worker";
    return;
  }

  const { data: cleParticipant, error: cleError } = await supabase
    .from("participants")
    .select("id")
    .eq("cle_auth_user_id", user.id)
    .eq("active", true)
    .limit(1)
    .maybeSingle();

  if (cleError) {
    setMessage(cleError.message);
    return;
  }

  if (cleParticipant) {
    window.location.href = "/cle";
    return;
  }

  const { data: supportCoordinator, error: coordinatorError } = await supabase
    .from("support_coordinators")
    .select("id")
    .eq("auth_user_id", user.id)
    .eq("active", true)
    .limit(1)
    .maybeSingle();

  if (coordinatorError) {
    setMessage(coordinatorError.message);
    return;
  }

  if (supportCoordinator) {
    window.location.href = "/sc";
    return;
  }

  await supabase.auth.signOut();
  setMessage("This login does not have an active DreamNote role yet.");
}
return (
    <main
      className="dn-auth-page"
      style={{
        minHeight: "100vh",
        padding: 30,
        fontFamily: "Arial",
        maxWidth: 500,
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
      }}
    >
      <div
        className="dn-auth-card"
        style={{
          background: "var(--dn-legacy-panel, #ffffff)",
          border: "1px solid var(--dn-border)",
          borderRadius: 18,
          padding: 28,
          boxShadow: "0 12px 30px rgba(31, 41, 55, 0.08)",
        }}
      >
      <h1 style={{ marginTop: 0, marginBottom: 8, color: "var(--dn-primary)" }}>
        Sign In
      </h1>
      <p style={{ marginTop: 0, color: "var(--dn-muted, #4b5563)" }}>
        Sign in with your email and password.
      </p>

      <form onSubmit={handleLogin}>
        <div>
          <input
            type="email"
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            style={{
              width: "100%",
              padding: 12,
              fontSize: 16,
              boxSizing: "border-box",
              borderRadius: 10,
              border: "1px solid var(--dn-border)",
            }}
          />
        </div>

        <div style={{ marginTop: 10 }}>
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            style={{
              width: "100%",
              padding: 12,
              fontSize: 16,
              boxSizing: "border-box",
              borderRadius: 10,
              border: "1px solid var(--dn-border)",
            }}
          />
        </div>

        <button
          type="submit"
          style={{
            width: "100%",
            marginTop: 14,
            padding: "12px 18px",
            fontSize: 16,
            cursor: "pointer",
            borderRadius: 10,
            border: "1px solid var(--dn-primary)",
            background: "var(--dn-primary)",
            color: "#ffffff",
            fontWeight: 700,
          }}
        >
          Login
        </button>
      </form>

      {message ? <p>{message}</p> : null}

      <button
        type="button"
        onClick={handleRequestPasswordReset}
        disabled={resetSending}
        style={{
          marginTop: 12,
          padding: 0,
          border: "none",
          background: "transparent",
          color: "var(--dn-blue, #2563eb)",
          cursor: resetSending ? "default" : "pointer",
          fontSize: 14,
          textDecoration: "underline",
        }}
      >
        {resetSending ? "Sending reset link..." : "Forgot password or need a new setup link?"}
      </button>

      {resetMessage ? (
        <p style={{ fontSize: 14, color: "var(--dn-muted, #4b5563)", lineHeight: 1.4 }}>
          {resetMessage}
        </p>
      ) : null}

      <div
        style={{
          marginTop: 24,
          paddingTop: 18,
          borderTop: "1px solid var(--dn-border)",
          fontSize: 14,
          lineHeight: 1.5,
          color: "var(--dn-muted, #4b5563)",
        }}
      >
        <p style={{ margin: 0 }}>
          If you have any issues or need help, email Bradley at{" "}
          <a href="mailto:bradley@supportsbroker.com">bradley@supportsbroker.com</a>.
        </p>
      </div>
      </div>
    </main>
  );
}
