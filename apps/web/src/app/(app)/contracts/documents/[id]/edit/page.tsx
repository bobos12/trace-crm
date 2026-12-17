import { requireUserPage } from "@/esign/lib/auth";
import { getOrg } from "@/esign/lib/org";
import { Editor } from "@/esign/components/editor/Editor";

export const dynamic = "force-dynamic";
export const metadata = { title: "Prepare document" };

export default async function EditDocument({ params: paramsP }: { params: Promise<{ id: string }> }) {
  const params = await paramsP;
  const user = await requireUserPage();
  const org = await getOrg(user.orgId);
  return <Editor mode="document" id={params.id} me={{ name: user.name === "Owner" ? org.name : user.name, email: user.email }} defaultDateFormat={org.dateFormat} timeZone={org.timezone} />;
}
