import { TestChimpHttpError } from "../core/client.js";

type Post = (path: string, body: unknown) => Promise<string>;

/** Change coverage is a Growth capability (and part of the free trial). Ingest answers 403 without it. */
export function withGrowthPlanMessage(post: Post): Post {
  return async (path, body) => {
    try {
      return await post(path, body);
    } catch (e) {
      if (e instanceof TestChimpHttpError && e.status === 403) {
        throw new Error(
          "Change coverage is part of the Growth plan and the free trial, and this org does not have it. " +
            "Compare plans in TestChimp, or ask us to enable it for your org.",
        );
      }
      throw e;
    }
  };
}
