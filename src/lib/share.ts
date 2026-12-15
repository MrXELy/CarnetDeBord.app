/** Enregistre le fichier (téléchargement), sur téléphone comme sur PC. */
export function saveFile(blob: Blob, name: string): void {
  // Type « octet-stream » : le fichier est enregistré, jamais ouvert dans un onglet (un PDF ouvert ainsi
  // depuis l'appli installée Firefox Android donne une page about:blank).
  const url = URL.createObjectURL(new File([blob], name, { type: 'application/octet-stream' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
