import multer from "multer";
import { ApiError } from "../utils/ApiError.js";

const MAX_SPREADSHEET_BYTES = 5 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(["csv", "xlsx"]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_SPREADSHEET_BYTES,
    files: 1,
  },
  fileFilter(req, file, cb) {
    const ext = String(file.originalname || "").toLowerCase().split(".").pop();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return cb(new ApiError(400, "Only .csv and .xlsx files are supported. Legacy .xls files must be saved as .xlsx or .csv."));
    }
    return cb(null, true);
  },
});

export function uploadSingleSpreadsheet(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
        return next(new ApiError(400, "Import file exceeds the 5 MB limit."));
      }
      return next(err instanceof ApiError ? err : new ApiError(400, err.message || "File upload failed."));
    }

    if (!req.file) {
      return next(new ApiError(400, "No spreadsheet file uploaded. Attach a .csv or .xlsx file under field 'file'."));
    }

    const ext = String(req.file.originalname || "").toLowerCase().split(".").pop();
    const buf = req.file.buffer;

    if (ext === "xlsx" && (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b)) {
      return next(new ApiError(400, "Invalid .xlsx file signature."));
    }
    if (ext === "csv" && buf.includes(0x00)) {
      return next(new ApiError(400, "Uploaded .csv file appears to be binary rather than UTF-8 text."));
    }

    return next();
  });
}
