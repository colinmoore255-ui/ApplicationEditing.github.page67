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
const adminStatus = document.querySelector("#admin-status");
const adminContent = document.querySelector("#admin-content");
const adminSubmissions = document.querySelector("#admin-submissions");
const submissionsKey = "editor-app-submissions";
const aiResponseKey = "editor-app-ai-response";
let submissions = loadSubmissions();

function loadSubmissions() {
  try {
    return JSON.parse(localStorage.getItem(submissionsKey) || "[]");
  } catch {
    return [];
  }
}

function saveSubmissions() {
  localStorage.setItem(submissionsKey, JSON.stringify(submissions));
}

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
    const selectedFiles = Array.from(fileInput.files);
    if (selectedFiles.length > 10) throw new Error("Upload between 1 and 10 image or video files.");
    if (selectedFiles.reduce((total, file) => total + file.size, 0) > 50 * 1024 * 1024) {
      throw new Error("The combined upload limit is 50 MB.");
    }
    if (selectedFiles.some((file) => !file.type.startsWith("image/") && !file.type.startsWith("video/"))) {
      throw new Error("Only image and video files are accepted.");
    }

    const submission = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      editorType: form.elements.editorType.value.trim(),
      role: form.elements.role.value,
      otherRole: form.elements.otherRole.value.trim(),
      software: form.elements.software.value.trim(),
      experience: form.elements.experience.value.trim(),
      files: selectedFiles.map((file) => ({ name: file.name, size: file.size, contentType: file.type })),
      aiSummary: "",
    };

    let aiSummary = "";
    try {
      const aiResponse = await fetch("/api/ai/submission", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          submission,
          previousResponseId: localStorage.getItem(aiResponseKey) || undefined,
        }),
      });
      const aiResult = await aiResponse.json();
      if (!aiResponse.ok) throw new Error(aiResult.error || "AI could not process the application.");
      aiSummary = aiResult.summary;
      if (aiResult.responseId) localStorage.setItem(aiResponseKey, aiResult.responseId);
    } catch (error) {
      aiSummary = "AI processing unavailable.";
      formStatus.textContent = `Saved locally, but AI processing failed: ${error.message}`;
    }

    submission.aiSummary = aiSummary;
    submissions.unshift(submission);
    saveSubmissions();

    form.reset();
    updateOtherRole();
    fileList.replaceChildren();
    if (!formStatus.textContent) formStatus.textContent = "Your application was submitted successfully.";
    renderSubmissions(submissions);
  } catch (error) {
    formStatus.textContent = error.message || "Your application could not be submitted.";
  } finally {
    submitButton.disabled = false;
  }
});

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
    heading.textContent = `Application #${submission.id.slice(0, 8)}`;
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
      item.textContent = `${file.name} (${formatFileSize(file.size)})`;
      files.append(item);
    });

    const aiHeading = document.createElement("h4");
    aiHeading.textContent = "AI summary";
    const aiSummary = document.createElement("p");
    aiSummary.textContent = submission.aiSummary || "No AI summary available.";
    card.append(heading, timestamp, fields, fileHeading, files, aiHeading, aiSummary);
    adminSubmissions.append(card);
  });
};

const loadSubmissionsForAdmin = () => {
  submissions = loadSubmissions();
  adminContent.hidden = false;
  renderSubmissions(submissions);
  adminStatus.textContent = submissions.length
    ? `${submissions.length} saved application${submissions.length === 1 ? "" : "s"}.`
    : "No applications have been submitted yet.";
};

adminOpenButton.addEventListener("click", () => {
  adminDialog.showModal();
  loadSubmissionsForAdmin();
});

adminCloseButton.addEventListener("click", () => adminDialog.close());
document.querySelector("#admin-refresh").addEventListener("click", loadSubmissionsForAdmin);
