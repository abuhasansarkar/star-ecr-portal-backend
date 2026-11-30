import { ApiError } from "../utils/ApiError.js";

export const validate = (schema) => (req, res, next) => {
  try {
    const parsed = schema.parse({
      body: req.body,
      query: req.query,
      params: req.params,
    });
    if (parsed.body) req.body = parsed.body;
    req.validated = parsed;
    return next();
  } catch (error) {
    if (error.issues) {
      const messages = error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
      return next(new ApiError(400, "Validation failed", messages));
    }
    return next(new ApiError(400, error.message));
  }
};
