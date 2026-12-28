# ---------------------------------------------------------------------------
# File store: private bucket, accessed only through presigned URLs
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "files" {
  bucket = "${local.name}-files-${data.aws_caller_identity.current.account_id}"

  # Holds every uploaded file version: Terraform refuses any plan that would delete it.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "files" {
  bucket                  = aws_s3_bucket.files.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "files" {
  bucket = aws_s3_bucket.files.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "files" {
  bucket = aws_s3_bucket.files.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Extra safety net: even a direct overwrite/delete outside the app keeps the prior object version.
resource "aws_s3_bucket_versioning" "files" {
  bucket = aws_s3_bucket.files.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_cors_configuration" "files" {
  bucket = aws_s3_bucket.files.id

  cors_rule {
    allowed_origins = local.allowed_origins
    allowed_methods = ["GET", "PUT", "HEAD"]
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
    max_age_seconds = 3600
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "files" {
  bucket     = aws_s3_bucket.files.id
  depends_on = [aws_s3_bucket_versioning.files]

  rule {
    id     = "abort-incomplete-multipart"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 3
    }
  }
}

# ---------------------------------------------------------------------------
# Static website bucket (private, served via CloudFront + OAC)
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "site" {
  bucket = "${local.name}-site-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "site" {
  bucket = aws_s3_bucket.site.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudFrontRead"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.site.arn}/*"
      Condition = {
        StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site.arn }
      }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.site]
}

locals {
  content_types = {
    html  = "text/html; charset=utf-8"
    js    = "application/javascript; charset=utf-8"
    css   = "text/css; charset=utf-8"
    svg   = "image/svg+xml"
    ico   = "image/x-icon"
    png   = "image/png"
    webp  = "image/webp"
    woff2 = "font/woff2"
    woff  = "font/woff"
    otf   = "font/otf"
    eot   = "application/vnd.ms-fontobject"
    sf2   = "audio/x-soundfont"
    sf3   = "audio/x-soundfont"
    md    = "text/markdown; charset=utf-8"
    json  = "application/json"
    txt   = "text/plain; charset=utf-8"
  }

  # The Vite build output. Run ./deploy.sh (or `npm run build` in web/) before plan/apply;
  # without web/dist/index.html the plan fails rather than uploading an empty site.
  site_dir  = "${path.module}/../web/dist"
  web_files = toset([for f in fileset(local.site_dir, "**") : f if !contains(["config.js", "index.html", "logo.png", "logo-light.png"], f)])
}

resource "aws_s3_object" "site" {
  for_each = local.web_files

  bucket       = aws_s3_bucket.site.id
  key          = each.value
  source       = "${local.site_dir}/${each.value}"
  etag         = filemd5("${local.site_dir}/${each.value}")
  content_type = lookup(local.content_types, reverse(split(".", each.value))[0], "application/octet-stream")
  # Vite puts content-hashed files under assets/, so they can be cached forever. Anything else
  # keeps its name, so it gets a short cache.
  cache_control = startswith(each.value, "assets/") ? "public, max-age=31536000, immutable" : "public, max-age=3600"
}

# The logo comes from var.logo_file, not the build, so each deployment can have its own.
moved {
  from = aws_s3_object.site["logo.png"]
  to   = aws_s3_object.logo
}

resource "aws_s3_object" "logo" {
  bucket        = aws_s3_bucket.site.id
  key           = "logo.png"
  source        = local.logo_path
  etag          = filemd5(local.logo_path)
  content_type  = "image/png"
  cache_control = "public, max-age=3600"
}

resource "aws_s3_object" "logo_light" {
  bucket        = aws_s3_bucket.site.id
  key           = "logo-light.png"
  source        = local.logo_light_path
  etag          = filemd5(local.logo_light_path)
  content_type  = "image/png"
  cache_control = "public, max-age=3600"
}

# index.html used to be one of the aws_s3_object.site objects. Without this, Terraform would
# delete that object and create this one in parallel; both use the same key, so the delete
# could remove the new page. "moved" turns it into a plain in-place update.
moved {
  from = aws_s3_object.site["index.html"]
  to   = aws_s3_object.index
}

# index.html is served with no-cache and points at the current asset version. It also
# preconnects to the API and Cognito so the first API call doesn't pay for a TLS handshake.
resource "aws_s3_object" "index" {
  bucket        = aws_s3_bucket.site.id
  key           = "index.html"
  content_type  = "text/html; charset=utf-8"
  cache_control = "no-cache"
  content = replace(
    replace(file("${local.site_dir}/index.html"), "<title>VDI File Share</title>", "<title>${var.app_name}</title>"),
    "<!--PRECONNECT-->",
    "<link rel=\"preconnect\" href=\"${aws_apigatewayv2_api.api.api_endpoint}\" crossorigin><link rel=\"preconnect\" href=\"https://${var.cognito_domain_prefix}.auth.${var.aws_region}.amazoncognito.com\" crossorigin>"
  )
}

# Runtime config consumed by the static site (no secrets in here).
resource "aws_s3_object" "config" {
  bucket        = aws_s3_bucket.site.id
  key           = "config.js"
  content_type  = "application/javascript; charset=utf-8"
  cache_control = "no-cache"
  content = <<-EOT
    window.APP_CONFIG = ${jsonencode({
  appName       = var.app_name
  accentColor   = var.accent_color
  apiUrl        = aws_apigatewayv2_api.api.api_endpoint
  cognitoDomain = "${var.cognito_domain_prefix}.auth.${var.aws_region}.amazoncognito.com"
  clientId      = aws_cognito_user_pool_client.web.id
  redirectUri   = "${local.site_url}/"
})};
  EOT
}
