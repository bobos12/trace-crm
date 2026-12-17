import "@/esign/esign.css";

// The page a client opens from a signing email. Public: no CRM login, no CRM sidebar.
export default function SignLayout({ children }: { children: React.ReactNode }) {
  return <div className="esign esign-public">{children}</div>;
}
