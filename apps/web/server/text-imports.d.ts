/** esbuild が文字として取り込む HTML（embed-pages.ts） */
declare module "*.html" {
  const text: string;
  export default text;
}
