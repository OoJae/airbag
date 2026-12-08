import Link from "next/link";

export default function NotFound() {
  return (
    <main id="main" className="mx-auto max-w-xl px-4 py-20 text-center">
      <div className="barrier-rule mx-auto mb-6 w-40" aria-hidden />
      <h1 className="text-3xl font-bold tracking-tight">Nothing touched this level</h1>
      <p className="mt-2 text-ink-2">The page you asked for does not exist.</p>
      <Link href="/board/" className="mt-6 inline-block font-semibold text-info underline-offset-2 hover:underline">
        Back to the Hit Board
      </Link>
    </main>
  );
}
