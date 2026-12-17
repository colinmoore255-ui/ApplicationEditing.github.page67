import { upload } from "@vercel/blob/client";

const form = document.querySelector("#application-form");
const roleOptions = document.querySelectorAll('input[name="role"]');
const otherRoleOption = document.querySelector("#other-role-option");
const otherRoleInput = document.querySelector("#other-role");
const fileInput = document.querySelector("#work-files");
const fileList = document.querySelector("#file-list");
const formStatus = document.querySelector("#form-status");
const tiltCards = document.querySelectorAll(".card-heading, .field-group");
const adminOpenButton = document.querySelector("#admin-open");
const adminDialog = document.querySelector("#admin-dialog");
const adminCloseButton = document.querySelector("#admin-close");
const adminLogin = document.querySelector("#admin-login");
const adminPassword = document.querySelector("#admin-password");
const adminStatus = document.querySelector("#admin-status");
const adminContent = document.querySelector("#admin-content");
const adminSubmissions = document.querySelector("#admin-submissions");
const useVercelUploads = import.meta.env.VITE_STORAGE_MODE === "vercel";

tiltCards.forEach((card) => {
  card.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch") return;

    const bounds = card.getBoundingClientRect();
    const horizontal = (event.clientX - bounds.left) / bounds.width - 0.5;
    const vertical = (event.clientY - bounds.top) / bounds.height - 0.5;

    card.style.setProperty("--tilt-x", `${-vertical * 8}deg`);
    card.style.setProperty("--tilt-y", `${horizontal * 8}deg`);
    card.classList.add("is-tilting");
  });

  card.addEventListener("pointerleave", () => {
    card.style.setProperty("--tilt-x", "0deg");
    card.style.setProperty("--tilt-y", "0deg");
    card.classList.remove("is-tilting");
  });
});

const formatFileSize = (bytes) => {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const readJsonResponse = async (response) => {
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new Error(
      "The application server returned a webpage instead of data. Deploy the backend to accept applications.",
    );
  }
  return response.json();
};

const updateOtherRole = () => {
  const isOther = otherRoleOption.checked;
  otherRoleInput.hidden = !isOther;
  otherRoleInput.required = isOther;
  if (!isOther) otherRoleInput.value = "";
};

roleOptions.forEach((option) => option.addEventListener("change", updateOtherRole));

fileInput.addEventListener("change", () => {
  fileList.replaceChildren();
  Array.from(fileInput.files).forEach((file) => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    const size = document.createElement("span");

    name.textContent = file.name;
    size.className = "file-size";
    size.textContent = formatFileSize(file.size);
    item.append(name, size);
    fileList.append(item);
  });
  formStatus.textContent = "";
});

form.addEventListener("input", () => {
  formStatus.textContent = "";
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  formStatus.textContent = "Submitting your application…";

  try {
    let response;
    if (useVercelUploads) {
      const selectedFiles = Array.from(fileInput.files);
      const totalBytes = selectedFiles.reduce((total, file) => total + file.size, 0);
      if (selectedFiles.length > 10) {
        throw new Error("Upload between 1 and 10 image or video files.");
      }
      if (totalBytes > 50 * 1024 * 1024) {
        throw new Error("The combined upload limit is 50 MB.");
      }
      const batchId = crypto.randomUUID();
      const uploadedFiles = [];
      for (const file of selectedFiles) {
        if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) {
          throw new Error("Only image and video files are accepted.");
        }
        const blob = await upload(file.name, file, {
          access: "private",
          handleUploadUrl: "/api/uploads",
          contentType: file.type,
          clientPayload: JSON.stringify({
            batchId,
            name: file.name,
            contentType: file.type,
            size: file.size,
          }),
        });
        uploadedFiles.push(blob.pathname);
      }

      response = await fetch("/api/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          editorType: form.elements.editorType.value,
          role: form.elements.role.value,
          otherRole: form.elements.otherRole.value,
          software: form.elements.software.value,
          experience: form.elements.experience.value,
          batchId,
          files: uploadedFiles,
        }),
      });
    } else {
      response = await fetch("/api/submissions", {
        method: "POST",
        body: new FormData(form),
      });
    }
    const result = await readJsonResponse(response);
    if (!response.ok) throw new Error(result.error || "Your application could not be submitted.");

    form.reset();
    updateOtherRole();
    fileList.replaceChildren();
    formStatus.textContent = "Your application was submitted successfully.";
  } catch (error) {
    formStatus.textContent = error.message || "Your application could not be submitted.";
  } finally {
    submitButton.disabled = false;
  }
});

const setAdminSignedIn = (signedIn) => {
  adminLogin.hidden = signedIn;
  adminContent.hidden = !signedIn;
  adminStatus.textContent = "";
};

const appendAdminField = (list, label, value) => {
  const term = document.createElement("dt");
  const detail = document.createElement("dd");
  term.textContent = label;
  detail.textContent = value;
  list.append(term, detail);
};

const renderSubmissions = (submissions) => {
  adminSubmissions.replaceChildren();
  if (submissions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "admin-empty";
    empty.textContent = "No applications have been submitted yet.";
    adminSubmissions.append(empty);
    return;
  }

  submissions.forEach((submission) => {
    const card = document.createElement("article");
    card.className = "admin-submission";

    const heading = document.createElement("h3");
    heading.textContent = `Application #${submission.id}`;
    const timestamp = document.createElement("time");
    timestamp.dateTime = submission.createdAt;
    timestamp.textContent = new Date(submission.createdAt).toLocaleString();
    const fields = document.createElement("dl");
    appendAdminField(fields, "Type of editor", submission.editorType);
    appendAdminField(fields, "Role", submission.role === "Other" ? submission.otherRole : submission.role);
    appendAdminField(fields, "Editing software", submission.software);
    appendAdminField(fields, "Experience", submission.experience);

    const fileHeading = document.createElement("h4");
    fileHeading.textContent = "Work samples";
    const files = document.createElement("ul");
    files.className = "admin-file-list";
    submission.files.forEach((file) => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = `/api/admin/files/${encodeURIComponent(file.id)}`;
      link.textContent = `${file.name} (${formatFileSize(file.size)})`;
      link.setAttribute("download", "");
      item.append(link);
      files.append(item);
    });

    card.append(heading, timestamp, fields, fileHeading, files);
    adminSubmissions.append(card);
  });
};

const loadSubmissions = async () => {
  adminStatus.textContent = "Loading applications…";
  try {
    const response = await fetch("/api/admin/submissions", { cache: "no-store" });
    const result = await readJsonResponse(response);
    if (response.status === 401) {
      setAdminSignedIn(false);
      return;
    }
    if (!response.ok) throw new Error(result.error || "Could not load applications.");
    setAdminSignedIn(true);
    renderSubmissions(result.submissions);
  } catch (error) {
    adminStatus.textContent = error.message || "Could not load applications.";
  }
};

adminOpenButton.addEventListener("click", () => {
  adminDialog.showModal();
  loadSubmissions();
});

adminCloseButton.addEventListener("click", () => adminDialog.close());

adminLogin.addEventListener("submit", async (event) => {
  event.preventDefault();
  adminStatus.textContent = "Signing in…";
  try {
    const response = await fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPassword.value }),
    });
    const result = await readJsonResponse(response);
    if (!response.ok) throw new Error(result.error || "Sign-in failed.");
    adminPassword.value = "";
    await loadSubmissions();
  } catch (error) {
    adminStatus.textContent = error.message || "Sign-in failed.";
  }
});

document.querySelector("#admin-refresh").addEventListener("click", loadSubmissions);

document.querySelector("#admin-logout").addEventListener("click", async () => {
  try {
    const response = await fetch("/api/admin/logout", { method: "POST" });
    if (!response.ok) throw new Error("Could not sign out.");
    adminSubmissions.replaceChildren();
    setAdminSignedIn(false);
    adminStatus.textContent = "You have signed out.";
  } catch (error) {
    adminStatus.textContent = error.message || "Could not sign out.";
  }
});
