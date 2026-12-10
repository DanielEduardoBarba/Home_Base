/** Side-effect and default CSS imports. Not a filter for missing TypeScript modules. */
declare module "*.css" {
  const css: string;
  export default css;
}
