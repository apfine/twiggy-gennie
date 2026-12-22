import { GroupApp } from "../../../components/GroupApp";

export default async function GroupPage({
  params,
  searchParams,
}: {
  params: Promise<{ code: string }>;
  searchParams: Promise<{ invite?: string }>;
}) {
  const { code } = await params;
  const query = await searchParams;
  return <GroupApp code={code} inviteToken={query.invite} />;
}
