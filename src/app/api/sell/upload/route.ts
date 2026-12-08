import sharp from "sharp";
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { UploadError } from "@/lib/uploadImage";

export const runtime = "nodejs";

export async function POST(req: Request) {
  try {
    const seller = await requireUser();

    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "No file uploaded" }, { status: 400 });
    }

    if (file.size === 0 || file.size > 4 * 1024 * 1024) {
      throw new UploadError("Upload an image up to 4 MB", 400);
    }
    const image = sharp(Buffer.from(await file.arrayBuffer()), { limitInputPixels: 32_000_000 });
    const metadata = await image.metadata().catch(() => null);
    if (!metadata || !["jpeg", "png", "webp", "gif", "heif"].includes(metadata.format)) {
      throw new UploadError("Upload a valid JPG, PNG, WebP, GIF, or AVIF image", 400);
    }
    const bytes = await image
      .rotate()
      .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer()
      .catch(() => {
        throw new UploadError("The photo could not be read", 400);
      });
    const photo = await prisma.listingPhoto.create({
      data: { sellerId: seller.id, bytes: new Uint8Array(bytes) },
      select: { id: true },
    });
    return NextResponse.json({ url: `/api/sell/photo/${photo.id}` }, { status: 201 });
  } catch (e) {
    if (e instanceof UploadError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    const msg = e instanceof Error ? e.message : "Error";
    const status = msg === "UNAUTHORIZED" ? 401 : msg === "FORBIDDEN" ? 403 : 500;
    return NextResponse.json(
      { error: msg === "UNAUTHORIZED" || msg === "FORBIDDEN" ? msg : "Upload failed" },
      { status },
    );
  }
}
